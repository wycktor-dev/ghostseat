// The engine runs in a separate process: it opens when streaming and closes after. If it crashes, the room stays
// open. The conversation is one JSON message per line.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { host, sandbox } from './sandbox.mjs';

const OPS = new Set(['start', 'stop', 'nat', 'offer', 'candidate', 'drop', 'tune', 'bench', 'source', 'float', 'drag']);

export class Engine {
  #child = null;
  #ready = null;
  #emit;
  #path;
  #env;
  #cache;
  #turn = null;
  #log;

  /** `emit` gets every notice from the engine, and `log` every line of its log. `cache` is a folder for what makes it open faster. */
  constructor(emit, log, dirs, cache) {
    this.#emit = emit;
    this.#log = log;
    this.#cache = cache;
    const file = `ghostseat-engine${process.platform === 'win32' ? '.exe' : ''}`;
    this.#path = dirs.map((d) => join(d, file)).find(existsSync);
  }

  /** Where the engine is. */
  get path() {
    return this.#path;
  }

  start() {
    if (this.#ready) return this.#ready;
    if (!this.#path) return Promise.reject(new Error('engine not found'));
    const turn = (this.#turn = {});
    return (this.#ready = this.#environment().then((env) => {
      if (this.#turn !== turn) throw new Error('cancelled');
      return this.#open(env);
    }));
  }

  /**
   * On Linux, uses the system's GStreamer when it has everything: it matches the graphics card there.
   * Otherwise, uses the parts that came with the app.
   */
  async #environment() {
    const dir = dirname(this.#path);
    const plain = sandbox ? { ...process.env, GHOSTSEAT_SANDBOX: sandbox.instance, GHOSTSEAT_SANDBOX_PID: String(process.pid) } : process.env;
    if (process.platform !== 'linux' || !existsSync(join(dir, 'lib'))) return plain;
    this.#env ??= await new Promise((resolve) => {
      const own = {
        ...plain,
        LD_LIBRARY_PATH: [host.path(join(dir, 'lib')), sandbox ? '' : process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
        GST_PLUGIN_PATH_1_0: '',
        GST_PLUGIN_SYSTEM_PATH_1_0: host.path(join(dir, 'gstreamer-1.0')),
        GST_REGISTRY_1_0: join(this.#cache, 'gstreamer.bin'),
        GST_REGISTRY_FORK: 'no',
      };
      const [file, args, env] = host.command(this.#path, ['--check'], plain);
      execFile(file, args, { timeout: 15_000, env }, (error) => resolve(error ? own : plain));
    });
    return this.#env;
  }

  #open(env) {
    const [file, args, vars] = host.command(this.#path, [], env);
    const child = (this.#child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: vars }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the engine did not answer')), 10_000);
      const gone = (why) => {
        clearTimeout(timer);
        reject(new Error(why));
        if (this.#child !== child) return;
        this.#log(why);
        this.#child = this.#ready = null;
        this.#emit({ ev: 'exit' });
      };
      child.on('error', (e) => gone(e.message));
      child.on('exit', (code, signal) => gone(`the engine closed (${signal ?? code})`));
      child.stdin.on('error', () => {});
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (process.env.GHOSTSEAT_DEBUG) console.error(line);
        // The time of the computer does not matter: the interface puts its own.
        this.#log(line.replace(/^time=\S+ /, '').replace(/^level=INFO msg=/, ''));
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.ev === 'ready') {
          clearTimeout(timer);
          resolve({ screen: m.screen === true });
        } else if (this.#child === child) this.#emit(m);
      });
    });
  }

  /** The minimised windows, on Windows: the list of Electron leaves them out. Empty when the engine cannot tell. */
  minimized() {
    if (!this.#path) return Promise.resolve([]);
    return new Promise((resolve) => {
      execFile(this.#path, ['--minimized'], { timeout: 5000, windowsHide: true }, (error, text) => {
        try {
          resolve((!error && JSON.parse(text)) || []);
        } catch {
          resolve([]);
        }
      });
    });
  }

  send(m) {
    if (this.#child && m && OPS.has(m.op)) this.#child.stdin.write(`${JSON.stringify(m)}\n`);
  }

  stop() {
    const child = this.#child;
    this.#child = this.#ready = this.#turn = null;
    if (!child) return;
    // Closing the input asks it to leave calmly. If it hangs, it is killed.
    child.stdin.end();
    const timer = setTimeout(() => child.kill(sandbox ? 'SIGTERM' : 'SIGKILL'), 4000);
    child.once('exit', () => clearTimeout(timer));
  }
}
