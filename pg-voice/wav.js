/* 16 bit PCM 单声道 WAV 编码 */
(function (g) {
  function encodeWav(float32, sampleRate) {
    const n = float32.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    let o = 44;
    for (let i = 0; i < n; i++, o += 2) { let s = Math.max(-1, Math.min(1, float32[i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7FFF, true); }
    return new Uint8Array(buf);
  }
  function readWavInfo(u8) {
    const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return { channels: v.getUint16(22, true), sampleRate: v.getUint32(24, true), bits: v.getUint16(34, true), dataBytes: v.getUint32(40, true) };
  }
  g.PGWav = { encodeWav, readWavInfo };
})(typeof window !== 'undefined' ? window : globalThis);
