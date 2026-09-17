// Test target: leaks instances of a named class and burns CPU on an interval.
// Prints "ready" once running; exits on SIGTERM.
class Leaky {
  constructor(i) {
    this.i = i;
    this.tag = `leaky-${i}`;
    this.buf = Buffer.alloc(64);
  }
}
globalThis.keep = [];
let counter = 0;
function hotLoop() {
  let x = 0;
  for (let i = 0; i < 200_000; i++) x += Math.sqrt(i);
  for (let i = 0; i < 50; i++) globalThis.keep.push(new Leaky(counter++));
  return x;
}
setInterval(hotLoop, 5);
process.on('SIGTERM', () => process.exit(0));
console.log('ready');
