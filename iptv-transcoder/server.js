/**
 * IPTV Transcoder Proxy
 * Recebe ?url=ORIGINAL_M3U8 e devolve stream H.264/AAC fMP4 (compatível navegador)
 * Resolve: CORS, codecs (AC3/HEVC), Mixed Content, latência
 */
const express = require('express');
const { spawn } = require('child_process');
const url = require('url');

const app = express();
const PORT = process.env.PORT || 3001;
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';

// Health check
app.get('/health', (req, res) => res.json({ ok: true, service: 'iptv-transcoder' }));

// Endpoint principal: /live?url=<encoded_m3u8_url>
app.get('/live', (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) {
    return res.status(400).send('Parâmetro "url" obrigatório (URL codificada do .m3u8)');
  }

  let decodedUrl;
  try {
    decodedUrl = decodeURIComponent(targetUrl);
  } catch (e) {
    return res.status(400).send('URL inválida');
  }

  // Validação básica: só aceita http/https
  if (!/^https?:\/\//i.test(decodedUrl)) {
    return res.status(400).send('URL deve ser http ou https');
  }

  console.log(`[${new Date().toISOString()}] Iniciando transcodificação: ${decodedUrl}`);

  // Headers para streaming progressivo
  res.set({
    'Content-Type': 'video/mp4',
    'Transfer-Encoding': 'chunked',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'X-Content-Type-Options': 'nosniff'
  });

  // FFmpeg: H.264 (baseline/main/high) + AAC -> fMP4 fragmentado (low latency)
  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-timeout', '10000000', // 10s timeout conexão
    '-i', decodedUrl,
    // Vídeo: H.264, preset veryfast, tune zerolatency, profile baseline (max compat)
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-tune', 'zerolatency',
    '-profile:v', 'baseline',
    '-level', '3.1',
    '-pix_fmt', 'yuv420p',
    '-maxrate', '3500k',
    '-bufsize', '7000k',
    '-g', '60', // keyframe every 2s @30fps
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    // Áudio: AAC LC 128k stereo
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ac', '2',
    '-ar', '48000',
    // Container: fMP4 (fragmentado, streamable)
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+faststart+default_base_moof',
    '-fflags', '+genpts',
    'pipe:1'
  ];

  const ffmpeg = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let startupLog = '';
  const startupTimeout = setTimeout(() => {
    if (!res.writableEnded) {
      console.error(`[${new Date().toISOString()}] FFmpeg startup timeout: ${startupLog}`);
      res.status(504).send('Timeout iniciando transcodificação');
      ffmpeg.kill('SIGKILL');
    }
  }, 15000);

  ffmpeg.stdout.on('data', (chunk) => {
    if (!res.writableEnded) {
      // Primeiros bytes = init segment (ftyp+moov). Envia direto.
      res.write(chunk);
    }
  });

  ffmpeg.stderr.on('data', (data) => {
    const msg = data.toString();
    startupLog += msg;
    // Log apenas erros relevantes
    if (msg.includes('error') || msg.includes('Error') || msg.includes('Failed')) {
      console.error(`[FFmpeg] ${msg.trim()}`);
    }
  });

  ffmpeg.on('error', (err) => {
    clearTimeout(startupTimeout);
    console.error(`[${new Date().toISOString()}] Erro spawn FFmpeg:`, err.message);
    if (!res.writableEnded) res.status(500).send('Erro interno no transcoder');
  });

  ffmpeg.on('close', (code, signal) => {
    clearTimeout(startupTimeout);
    console.log(`[${new Date().toISOString()}] FFmpeg saiu: code=${code}, signal=${signal}`);
    if (!res.writableEnded) res.end();
  });

  // Cliente desconectou -> mata FFmpeg
  req.on('close', () => {
    clearTimeout(startupTimeout);
    if (!ffmpeg.killed) ffmpeg.kill('SIGKILL');
  });
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM recebido, encerrando...');
  process.exit(0);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 IPTV Transcoder rodando na porta ${PORT}`);
  console.log(`   Endpoint: http://localhost:${PORT}/live?url=<encoded_m3u8>`);
});