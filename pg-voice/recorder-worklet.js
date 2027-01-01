// AudioWorklet：把第一声道的原始样本原样送回主线程
class PGCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('pg-capture', PGCapture);
