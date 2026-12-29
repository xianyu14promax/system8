/* 逐行差异：前端本地计算，无第三方依赖。 */

export type DiffRowType = 'same' | 'add' | 'remove';

export interface DiffRow {
  type: DiffRowType;
  text: string;
  /** 旧文本行号（1 起，add 行为空） */
  oldLine: number | null;
  /** 新文本行号（1 起，remove 行为空） */
  newLine: number | null;
}

const MAX_LINES = 4000;

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(0, MAX_LINES);
}

export function diffLines(oldText: string, newText: string): DiffRow[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const m = a.length;
  const n = b.length;
  /* 稀疏矩阵会爆内存，先做公共前后缀裁剪。 */
  let head = 0;
  while (head < m && head < n && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < m - head && tail < n - head && a[m - 1 - tail] === b[n - 1 - tail]) tail += 1;

  const rows: DiffRow[] = [];
  for (let i = 0; i < head; i += 1) rows.push({ type: 'same', text: a[i], oldLine: i + 1, newLine: i + 1 });

  const midA = a.slice(head, m - tail);
  const midB = b.slice(head, n - tail);
  if (midA.length && midB.length && midA.length * midB.length <= 250000) {
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        table[i * width + j] = midA[i] === midB[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        rows.push({ type: 'same', text: midA[i], oldLine: head + i + 1, newLine: head + j + 1 });
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        rows.push({ type: 'remove', text: midA[i], oldLine: head + i + 1, newLine: null });
        i += 1;
      } else {
        rows.push({ type: 'add', text: midB[j], oldLine: null, newLine: head + j + 1 });
        j += 1;
      }
    }
    while (i < midA.length) {
      rows.push({ type: 'remove', text: midA[i], oldLine: head + i + 1, newLine: null });
      i += 1;
    }
    while (j < midB.length) {
      rows.push({ type: 'add', text: midB[j], oldLine: null, newLine: head + j + 1 });
      j += 1;
    }
  } else if (midA.length || midB.length) {
    midA.forEach((text, index) => rows.push({ type: 'remove', text, oldLine: head + index + 1, newLine: null }));
    midB.forEach((text, index) => rows.push({ type: 'add', text, oldLine: null, newLine: head + index + 1 }));
  }

  for (let k = 0; k < tail; k += 1) {
    rows.push({ type: 'same', text: a[m - tail + k], oldLine: m - tail + k + 1, newLine: n - tail + k + 1 });
  }
  return rows;
}

export function diffStat(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.type === 'add') added += 1;
    else if (row.type === 'remove') removed += 1;
  }
  return { added, removed };
}
