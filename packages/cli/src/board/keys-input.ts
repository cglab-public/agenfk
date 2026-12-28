/** GH-458 — raw terminal input to the key and mouse event names the board understands. */

/** Raw stdin bytes -> key names reduceKey understands. */
export function parseKeys(chunk: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < chunk.length) {
    const rest = chunk.slice(i);
    const seq = ([
      ['\u001b[A', 'up'], ['\u001b[B', 'down'], ['\u001b[C', 'right'], ['\u001b[D', 'left'],
      ['\u001bOA', 'up'], ['\u001bOB', 'down'], ['\u001bOC', 'right'], ['\u001bOD', 'left'],
    ] as const).find(([s]) => rest.startsWith(s));
    if (seq) { keys.push(seq[1]); i += seq[0].length; continue; }
    // SGR mouse: ESC [ < button ; x ; y (M press | m release), 1-based cells.
    const mouse = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
    if (mouse) {
      i += mouse[0].length;
      if (mouse[4] === 'M') {
        const b = Number(mouse[1]);
        const at = `${Number(mouse[2]) - 1}:${Number(mouse[3]) - 1}`;
        if (b === 64) keys.push(`wheelup:${at}`);
        else if (b === 65) keys.push(`wheeldown:${at}`);
        else if ((b & 3) === 0 && b < 32) keys.push(`click:${at}`);
      }
      continue;
    }
    const ch = [...rest][0];
    i += ch.length;
    if (ch === '\r' || ch === '\n') keys.push('enter');
    else if (ch === '\u001b') {
      // A lone ESC, or the start of a sequence we do not handle: skip the rest of it.
      const m = /^(?:\[[0-9;?]*[ -/]*[@-~]|O[ -~])/.exec(chunk.slice(i));
      if (m) i += m[0].length;
      else keys.push('escape');
    } else if (ch === '\u007f' || ch === '\b') keys.push('backspace');
    else if (ch === '\u0003') keys.push('ctrl-c');
    else keys.push(ch);
  }
  return keys;
}
