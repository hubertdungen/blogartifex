const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const { timingSafeEqual } = require('crypto');
const { send, authorise, readBody } = require('./apiAuth');

// For packaged releases, runtime/model files live beside the executable.
const root = process.pkg ? path.dirname(process.execPath) : __dirname;
const python = process.env.BLOGARTIFEX_VOICE_PYTHON || path.join(root, '.voice-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const workerFile = path.join(root, 'voice/worker.py');
const modelDir = path.join(root, 'voice/models');
const VOICES = [
  { id: 'pt_PT-tugao', name: 'Tugão · Português de Portugal', lang: 'pt-PT' },
  { id: 'pt_PT-voice3', name: 'Voz 3 · OpenVoiceOS · tom médio · Português de Portugal', lang: 'pt-PT' },
  { id: 'pt_PT-voice4', name: 'Voz 4 · OpenVoiceOS · tom grave · Português de Portugal', lang: 'pt-PT' },
  { id: 'af_heart', name: 'Heart · Kokoro · English (USA)', lang: 'en-US' },
  ...[['af_bella','Bella'],['af_nicole','Nicole'],['af_sarah','Sarah'],['am_michael','Michael'],['am_fenrir','Fenrir']].map(([id,name]) => ({ id, name: name + ' · Kokoro · English (USA)', lang: 'en-US' })),
  ...['miro','dii'].map(name => ({ id: 'phoonnx_'+name, name: name[0].toUpperCase()+name.slice(1)+' · Portugal · uso não comercial', lang: 'pt-PT' })),
  { id: 'kokoro_eu_pt', name: 'Tuga · Kokoro · Português de Portugal', lang: 'pt-PT' },
  { id: 'sopro_pt_PT', name: 'Sopro · referência Tugão · Português de Portugal', lang: 'pt-PT' },
  { id: 'sopro_en_US', name: 'Sopro · referência Heart · English (USA)', lang: 'en-US' },
  ...['Bella','Jasper','Luna','Bruno','Rosie','Hugo','Kiki','Leo'].map(name => ({ id: 'kitten_'+name, name: name + ' · Kitten · English (USA)', lang: 'en-US' }))
];
const availableVoices = () => {
  if (!fs.existsSync(python) || !fs.existsSync(workerFile)) return [];
  const kokoro = ['kokoro-v1.0.int8.onnx', 'voices-v1.0.bin'].every(name => fs.existsSync(path.join(modelDir, name)));
  const piper = ['pt_PT-tugao-medium.onnx', 'pt_PT-tugao-medium.onnx.json'].every(name => fs.existsSync(path.join(modelDir, name)));
  // Own Sopro voices: voice/models/sopro/ref/<Nome>.pt.wav or .en.wav
  const refDir = path.join(modelDir, 'sopro/ref');
  const own = fs.existsSync(path.join(modelDir, 'sopro/ready.json')) && fs.existsSync(refDir) ? fs.readdirSync(refDir).map(f => f.match(/^([A-Za-z0-9_-]+)\.(pt|en)\.(wav|mp3|flac|ogg)$/i)).filter(Boolean).map(m => ({ id: 'sopro_ref_' + m[1], name: m[1].replace(/[_-]+/g, ' ') + ' · Sopro · voz própria · ' + (m[2] === 'pt' ? 'Português de Portugal' : 'English (USA)'), lang: m[2] === 'pt' ? 'pt-PT' : 'en-US' })) : [];
  return own.concat(VOICES.filter(voice => {
    if (voice.id === 'pt_PT-tugao') return piper;
    if (voice.id.startsWith('phoonnx_')) return fs.existsSync(path.join(modelDir, 'phoonnx-'+voice.id.slice(8)+'/ready.json'));
    if (voice.id === 'kokoro_eu_pt') return fs.existsSync(path.join(modelDir, 'kokoro-eu-pt/ready.json'));
    if (voice.id.startsWith('sopro_')) return fs.existsSync(path.join(modelDir, 'sopro/ready.json'));
    if (voice.id.startsWith('kitten_')) return fs.existsSync(path.join(modelDir, 'kitten/ready.json'));
    return kokoro;
  }));
};
// The engine runs in its own systemd user scope with a low CPU weight: when anything else needs the processor
// (Jellyfin, shares, the desktop) the kernel gives it way at once. The Lectoria tunes the scope's CPUQuota
// (time running, other apps, temperature). Without a user systemd it simply runs as a plain child.
const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const scoped = process.platform === 'linux' && process.env.BLOGARTIFEX_VOICE_SCOPE !== '0' && (() => {
  try { return require('child_process').spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir }, timeout: 10000 }).status === 0; } catch { return false; }
})();
let worker;
let pending;
let idleTimer;
let reserved = false;
const FALLBACK_VOICE = 'pt_PT-tugao';

// The Sopro voices load a large model; on a machine that is swapping or has a long run queue that load never
// finishes and, because the engine serves one passage at a time, it also blocks the small Piper voice. Under
// pressure the reader gets the fast Piper voice straight away instead of a request that hangs for minutes.
function underPressure() {
  let available = Infinity;
  try {
    const match = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+) kB/);
    if (match) available = Number(match[1]) * 1024;
  } catch { /* not Linux: judge by load only */ }
  const cores = os.cpus()?.length || 1;
  return os.loadavg()[0] > Math.max(8, cores * 2) || available < 1200 * 1024 * 1024;
}

function abortPending() {
  if (pending) { const job = pending; pending = null; job.reject(new Error('aborted')); }
  releaseWorker();
}

function generateWithin(payload, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { abortPending(); reject(new Error('timeout')); }, ms);
    generate(payload).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}

function releaseWorker() {
  clearTimeout(idleTimer);
  const old = worker;
  worker = null;
  if (old) old.kill();
}

function generate(payload) {
  clearTimeout(idleTimer);
  return new Promise((resolve, reject) => {
    if (!worker) {
      const child = scoped
        ? spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--unit=voz-motor-' + Date.now(), '-p', 'CPUWeight=20', python, '-u', workerFile], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } })
        : spawn(python, ['-u', workerFile], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      worker = child;
      // Never log article text or Python diagnostics that may include it.
      child.stderr.on('data', () => {});
      const fail = () => {
        if (worker !== child) return;
        worker = null;
        if (pending) { const job = pending; pending = null; job.reject(new Error('worker-unavailable')); }
      };
      child.on('error', fail);
      child.on('exit', fail);
      child.stdin.on('error', fail);
      readline.createInterface({ input: child.stdout }).on('line', line => {
        if (worker !== child || !pending) return;
        const job = pending;
        pending = null;
        try {
          const result = JSON.parse(line);
          if (!result.audio) throw new Error('synthesis-failed');
          const wav = Buffer.from(result.audio, 'base64');
          if (wav.toString('ascii', 0, 4) !== 'RIFF') throw new Error('invalid-audio');
          job.resolve(wav);
        } catch (error) { job.reject(error); }
        idleTimer = setTimeout(releaseWorker, 5 * 60 * 1000);
        idleTimer.unref();
      });
    }
    pending = { resolve, reject };
    worker.stdin.write(JSON.stringify(payload) + '\n');
  });
}

async function handleVoice(req, res, url) {
  if (url.pathname === '/api/voice/status') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method' }, { Allow: 'GET' });
    const voices = availableVoices();
    return send(res, 200, { available: voices.length > 0, voices, pressure: underPressure() });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method' }, { Allow: 'POST' });
  // An optional server-to-server bridge lets the local reader reuse this worker.
  // The secret is never sent to a browser; external callers still use Google auth.
  let bridge = false;
  const remote = req.socket?.remoteAddress;
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) && process.env.BLOGARTIFEX_VOICE_BRIDGE_KEY_FILE) {
    try {
      const expected = Buffer.from(fs.readFileSync(process.env.BLOGARTIFEX_VOICE_BRIDGE_KEY_FILE, 'utf8').trim());
      const supplied = Buffer.from(req.headers['x-voice-bridge'] || '');
      bridge = expected.length >= 32 && expected.length === supplied.length && timingSafeEqual(expected, supplied);
    } catch { /* A missing bridge key must never bypass normal authentication. */ }
  }
  if (!bridge && !await authorise(req, res)) return;
  let payload;
  try {
    payload = JSON.parse((await readBody(req, 16000)).toString('utf8'));
    if (!payload || typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 1800
      || typeof payload.rate !== 'number' || !Number.isFinite(payload.rate) || payload.rate < 0.5 || payload.rate > 2
      || !(VOICES.some(voice => voice.id === payload.voice) || /^sopro_ref_[A-Za-z0-9_-]+$/.test(payload.voice))) throw new Error('invalid');
  } catch (error) { return send(res, error.status || 400, { error: 'invalid-request' }); }
  if (!availableVoices().some(voice => voice.id === payload.voice)) return send(res, 503, { error: 'voice-unavailable' });
  if (res.destroyed) return;
  if (reserved) return send(res, 429, { error: 'busy' }, { 'Retry-After': '2' });
  const hasFallback = availableVoices().some(voice => voice.id === FALLBACK_VOICE);
  let usedVoice = payload.voice;
  let fallbackReason = '';
  if (hasFallback && usedVoice !== FALLBACK_VOICE && /^sopro/.test(usedVoice) && underPressure()) {
    usedVoice = FALLBACK_VOICE;
    fallbackReason = 'pressure';
  }
  reserved = true;
  let cancelled = false;
  const cancel = () => {
    if (res.writableEnded) return;
    cancelled = true;
    if (pending) { const job = pending; pending = null; job.reject(new Error('cancelled')); }
    releaseWorker();
  };
  res.on('close', cancel);
  const timeout = setTimeout(cancel, bridge ? 900000 : 810000); // a throttled background passage may take minutes
  try {
    let wav;
    try {
      wav = await generateWithin({ text: payload.text, voice: usedVoice, rate: payload.rate },
        usedVoice === FALLBACK_VOICE ? (bridge ? 900000 : 600000) : 180000);
    } catch (error) {
      // If the chosen voice fails (or never finishes loading), the passage is still read with the fast Piper voice.
      if (cancelled || usedVoice === FALLBACK_VOICE || !hasFallback) throw error;
      usedVoice = FALLBACK_VOICE;
      fallbackReason = 'failed';
      wav = await generateWithin({ text: payload.text, voice: usedVoice, rate: payload.rate }, bridge ? 900000 : 600000);
    }
    if (!cancelled) send(res, 200, wav, {
      'Content-Type': 'audio/wav',
      'X-Content-Type-Options': 'nosniff',
      ...(fallbackReason ? { 'X-Voice-Fallback': usedVoice, 'X-Voice-Fallback-Reason': fallbackReason } : {})
    });
  } catch {
    if (!res.destroyed) send(res, cancelled ? 504 : 502, { error: 'synthesis-failed' });
  } finally {
    clearTimeout(timeout);
    res.removeListener('close', cancel);
    reserved = false;
  }
}
process.once('exit', releaseWorker);
module.exports = { handleVoice, availableVoices, shutdownVoice: releaseWorker };
