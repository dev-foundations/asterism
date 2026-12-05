// A tiny interactive console program used by the integration tests. It runs inside a
// real ConPTY session exactly like Claude Code or Codex would, in raw keyboard mode.
//   echo X   -> prints "ECHO X"          count [ms] / stop -> prints TICK n every 150 ms (or ms)
//   color    -> truecolor + background   alt / noalt  -> enter / leave the alternate screen
//   bell     -> BEL                       notify X     -> OSC 9 desktop notification
//   title X  -> sets the window title     exit N       -> exits with code N
//   flood N  -> N MiB of lines, as fast as the terminal takes them, then "FLOOD DONE"
const out = (s) => process.stdout.write(s);

process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');

out(`\x1b[1;32mFIXTURE READY\x1b[0m ${process.stdout.columns}x${process.stdout.rows} pid=${process.pid}\r\n`);
process.stdout.on('resize', () => out(`SIZE ${process.stdout.columns}x${process.stdout.rows}\r\n`));

let line = '';
let ticker;

process.stdin.on('data', (chunk) => {
  out(`IN ${JSON.stringify(chunk)}\r\n`);
  if (chunk.startsWith('\x1b')) return;
  for (const ch of chunk) {
    if (ch === '\r' || ch === '\n') {
      run(line.trim());
      line = '';
    } else if (ch >= ' ') {
      line += ch;
    }
  }
});

function run(cmd) {
  const space = cmd.indexOf(' ');
  const name = space < 0 ? cmd : cmd.slice(0, space);
  const arg = space < 0 ? '' : cmd.slice(space + 1);
  switch (name) {
    case 'echo':
      out(`ECHO ${arg}\r\n`);
      break;
    case 'count': {
      let n = 0;
      clearInterval(ticker);
      ticker = setInterval(() => out(`TICK ${++n}\r\n`), Number(arg) || 150);
      break;
    }
    case 'stop':
      clearInterval(ticker);
      out('STOPPED\r\n');
      break;
    case 'color':
      out('\x1b[38;2;255;100;0mORANGE\x1b[0m \x1b[44;97mBLUEBG\x1b[0m\r\n');
      break;
    case 'alt':
      out('\x1b[?1049h\x1b[2J\x1b[H\x1b[7m ALT SCREEN \x1b[0m\x1b[5;10HCENTER');
      break;
    case 'noalt':
      out('\x1b[?1049lBACK ON MAIN\r\n');
      break;
    case 'bell':
      out('\x07');
      break;
    case 'notify':
      out(`\x1b]9;${arg || 'hello'}\x07`);
      break;
    case 'title':
      out(`\x1b]0;${arg}\x07`);
      break;
    case 'flood': {
      const row = 'x'.repeat(98) + '\r\n';
      let left = (Number(arg) || 1) * 1024 * 1024;
      const step = () => {
        let chunk = '';
        for (let i = 0; i < 512 && left > 0; i++, left -= row.length) chunk += row;
        out(chunk);
        if (left > 0) setImmediate(step);
        else out('FLOOD DONE\r\n');
      };
      step();
      break;
    }
    case 'exit':
      process.exit(Number(arg || 0));
      break;
    default:
      if (cmd) out(`UNKNOWN ${cmd}\r\n`);
  }
}
