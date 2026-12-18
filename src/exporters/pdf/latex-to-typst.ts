/**
 * Converts common LaTeX math syntax into valid Typst math markup.
 * Falls back safely to quoted literal math/code when constructs cannot be mapped cleanly.
 */

const SYMBOL_MAP: Record<string, string> = {
  '\\alpha': 'alpha',
  '\\beta': 'beta',
  '\\gamma': 'gamma',
  '\\delta': 'delta',
  '\\epsilon': 'epsilon',
  '\\varepsilon': 'epsilon.alt',
  '\\zeta': 'zeta',
  '\\eta': 'eta',
  '\\theta': 'theta',
  '\\vartheta': 'theta.alt',
  '\\iota': 'iota',
  '\\kappa': 'kappa',
  '\\lambda': 'lambda',
  '\\mu': 'mu',
  '\\nu': 'nu',
  '\\xi': 'xi',
  '\\pi': 'pi',
  '\\rho': 'rho',
  '\\sigma': 'sigma',
  '\\tau': 'tau',
  '\\upsilon': 'upsilon',
  '\\phi': 'phi',
  '\\varphi': 'phi.alt',
  '\\chi': 'chi',
  '\\psi': 'psi',
  '\\omega': 'omega',
  '\\Gamma': 'Gamma',
  '\\Delta': 'Delta',
  '\\Theta': 'Theta',
  '\\Lambda': 'Lambda',
  '\\Xi': 'Xi',
  '\\Pi': 'Pi',
  '\\Sigma': 'Sigma',
  '\\Phi': 'Phi',
  '\\Psi': 'Psi',
  '\\Omega': 'Omega',
  '\\pm': 'plus.minus',
  '\\mp': 'minus.plus',
  '\\times': 'times',
  '\\div': 'div',
  '\\cdot': 'dot.op',
  '\\ast': 'ast.op',
  '\\star': 'star.op',
  '\\leq': 'lt.eq',
  '\\le': 'lt.eq',
  '\\geq': 'gt.eq',
  '\\ge': 'gt.eq',
  '\\neq': 'eq.not',
  '\\ne': 'eq.not',
  '\\approx': 'approx',
  '\\equiv': 'equiv',
  '\\sim': 'tilde.op',
  '\\propto': 'prop',
  '\\infty': 'infinity',
  '\\partial': 'diff',
  '\\nabla': 'nabla',
  '\\sum': 'sum',
  '\\prod': 'product',
  '\\int': 'integral',
  '\\iint': 'integral.double',
  '\\oint': 'integral.cont',
  '\\lim': 'lim',
  '\\sup': 'sup',
  '\\inf': 'inf',
  '\\max': 'max',
  '\\min': 'min',
  '\\arg': 'arg',
  '\\sin': 'sin',
  '\\cos': 'cos',
  '\\tan': 'tan',
  '\\log': 'log',
  '\\ln': 'ln',
  '\\exp': 'exp',
  '\\det': 'det',
  '\\in': 'in',
  '\\notin': 'in.not',
  '\\subset': 'subset',
  '\\subseteq': 'subset.eq',
  '\\cup': 'union',
  '\\cap': 'sect',
  '\\emptyset': 'emptyset',
  '\\forall': 'forall',
  '\\exists': 'exists',
  '\\neg': 'not',
  '\\land': 'and',
  '\\lor': 'or',
  '\\implies': '==>',
  '\\iff': '<==>',
  '\\to': '->',
  '\\rightarrow': '->',
  '\\leftarrow': '<-',
  '\\leftrightarrow': '<->',
  '\\Rightarrow': '=>',
  '\\Leftarrow': '<=',
  '\\mapsto': '|->',
  '\\dots': 'dots.h',
  '\\ldots': 'dots.h',
  '\\cdots': 'dots.c',
  '\\vdots': 'dots.v',
  '\\langle': 'chevron.l',
  '\\rangle': 'chevron.r',
  '\\lfloor': 'floor.l',
  '\\rfloor': 'floor.r',
  '\\lceil': 'ceil.l',
  '\\rceil': 'ceil.r',
  '\\|': 'parallel',
  '\\,': 'thin',
  '\\;': 'med',
  '\\quad': 'quad',
  '\\qquad': 'wide',
};

function readBraceGroup(str: string, startIndex: number): { content: string; nextIndex: number } | null {
  let idx = startIndex;
  while (idx < str.length && /\s/.test(str[idx]!)) idx++;
  if (idx >= str.length) return null;
  if (str[idx] !== '{') {
    return { content: str[idx]!, nextIndex: idx + 1 };
  }
  let depth = 0;
  const contentStart = idx + 1;
  while (idx < str.length) {
    const ch = str[idx]!;
    if (ch === '\\' && idx + 1 < str.length) {
      idx += 2;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { content: str.slice(contentStart, idx), nextIndex: idx + 1 };
      }
    }
    idx++;
  }
  return null;
}

function replaceCommandWithArgs(
  input: string,
  cmd: string,
  argCount: number,
  replacer: (args: string[]) => string,
): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input.startsWith(cmd, i)) {
      const after = input[i + cmd.length];
      if (!after || !/[a-zA-Z]/.test(after)) {
        let cursor = i + cmd.length;
        const args: string[] = [];
        let ok = true;
        for (let a = 0; a < argCount; a++) {
          const grp = readBraceGroup(input, cursor);
          if (!grp) {
            ok = false;
            break;
          }
          args.push(grp.content);
          cursor = grp.nextIndex;
        }
        if (ok) {
          out += replacer(args);
          i = cursor;
          continue;
        }
      }
    }
    out += input[i]!;
    i++;
  }
  return out;
}

function convertTexInner(raw: string): string {
  let s = raw.trim();

  // Strip \left and \right sizing prefixes
  s = s.replace(/\\left\s*([({|.])/g, '$1');
  s = s.replace(/\\right\s*([)}|.])/g, '$1');
  s = s.replace(/\\left\s*\\([{}[\]])/g, '$1');
  s = s.replace(/\\right\s*\\([{}[\]])/g, '$1');
  s = s.replace(/\\(left|right)\s*\./g, '');

  // Environments like \begin{bmatrix} ... \end{bmatrix} -> mat(...)
  s = s.replace(
    /\\begin\{(?:p|b|v|V)?matrix\}([\s\S]*?)\\end\{(?:p|b|v|V)?matrix\}/g,
    (_m, inner: string) => {
      const rows = inner
        .trim()
        .split(/\\\\/)
        .map((row) => row.split('&').map((cell) => convertTexInner(cell)).join(', '));
      return `mat(${rows.join('; ')})`;
    },
  );

  // \begin{cases} ... \end{cases} -> cases(...)
  s = s.replace(/\\begin\{cases\}([\s\S]*?)\\end\{cases\}/g, (_m, inner: string) => {
    const rows = inner
      .trim()
      .split(/\\\\/)
      .map((row) => row.split('&').map((cell) => convertTexInner(cell)).join(' '));
    return `cases(${rows.join(', ')})`;
  });

  // Replace \frac, \dfrac, \tfrac, \sqrt, \text, \mathrm, \mathbf, \mathbb, \hat, \bar, \vec
  s = replaceCommandWithArgs(s, '\\frac', 2, ([a, b]) => `frac(${convertTexInner(a!)}, ${convertTexInner(b!)})`);
  s = replaceCommandWithArgs(s, '\\dfrac', 2, ([a, b]) => `frac(${convertTexInner(a!)}, ${convertTexInner(b!)})`);
  s = replaceCommandWithArgs(s, '\\tfrac', 2, ([a, b]) => `frac(${convertTexInner(a!)}, ${convertTexInner(b!)})`);
  s = replaceCommandWithArgs(s, '\\binom', 2, ([a, b]) => `binom(${convertTexInner(a!)}, ${convertTexInner(b!)})`);
  s = replaceCommandWithArgs(s, '\\sqrt', 1, ([a]) => `sqrt(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(
    s,
    '\\text',
    1,
    ([a]) => `"${(a ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
  );
  s = replaceCommandWithArgs(s, '\\mathrm', 1, ([a]) => `upright(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\mathbf', 1, ([a]) => `bold(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\boldsymbol', 1, ([a]) => `bold(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\mathbb', 1, ([a]) => `bb(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\mathcal', 1, ([a]) => `cal(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\hat', 1, ([a]) => `hat(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\bar', 1, ([a]) => `overline(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\overline', 1, ([a]) => `overline(${convertTexInner(a!)})`);
  s = replaceCommandWithArgs(s, '\\vec', 1, ([a]) => `arrow(${convertTexInner(a!)})`);

  // Convert ^{...} and _{...}
  s = s.replace(/\^\{([^{}]+)\}/g, '^($1)');
  s = s.replace(/_\{([^{}]+)\}/g, '_($1)');

  // Replace known TeX symbols longest-first
  const keys = Object.keys(SYMBOL_MAP).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}(?![a-zA-Z])`, 'g');
    s = s.replace(re, ` ${SYMBOL_MAP[key]!} `);
  }

  // Convert remaining {group} -> (group) carefully, keeping Typst math delimiters ($ and #) quoted
  s = s.replace(/\\([$#])/g, '"$1"');
  s = s.replace(/\\([{}_%&])/g, '$1');
  s = s.replace(/\{([^{}]+)\}/g, '($1)');

  // If any unknown backslash macro remains, fall back to a quoted safe string inside math
  if (/\\[a-zA-Z]+/.test(s)) {
    return `"${raw.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  return s.replace(/\s+/g, ' ').trim();
}

const TYPST_KNOWN_MATH_IDENTIFIERS = new Set<string>([
  // Greek letters & standard math symbols
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa',
  'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega',
  'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Phi', 'Psi', 'Omega',
  'plus', 'minus', 'times', 'div', 'dot', 'ast', 'star', 'lt', 'gt', 'eq', 'not',
  'approx', 'equiv', 'tilde', 'prop', 'infinity', 'oo', 'diff', 'partial', 'nabla',
  'sum', 'product', 'integral', 'lim', 'limsup', 'liminf', 'sup', 'inf', 'max', 'min',
  'arg', 'sin', 'cos', 'tan', 'csc', 'sec', 'cot', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'det', 'gcd', 'hom', 'ker', 'Pr', 'dim', 'deg', 'mod',
  'in', 'subset', 'union', 'sect', 'emptyset', 'forall', 'exists', 'and', 'or',
  'dots', 'chevron', 'floor', 'ceil', 'parallel', 'thin', 'med', 'quad', 'wide',
  'alt', 'op', 'double', 'cont', 'h', 'c', 'v', 'l', 'r',
  // Typst math functions & wrappers emitted by convertTexInner or standard math
  'frac', 'binom', 'sqrt', 'mat', 'cases', 'upright', 'bold', 'bb', 'cal', 'hat', 'overline',
  'underline', 'arrow', 'vec', 'cancel', 'abs', 'norm', 'lr', 'limits', 'scripts', 'dif',
  'text', 'italic', 'serif', 'sans', 'mono', 'frak', 'display', 'inline', 'stretch', 'accent',
  'grave', 'acute', 'breve', 'check', 'ddot', 'dddot', 'ddddot', 'ov', 'un', 'underbrace', 'overbrace',
]);

/**
 * Quotes any unquoted multi-letter identifier outside Typst string literals that is not
 * a built-in Typst math symbol/function (e.g. `ollama`, `total`, `rms` -> `"ollama"`),
 * preventing `unknown variable: ...` compilation failures in Typst.
 */
function quoteUnknownTypstMathIdentifiers(typstMath: string): string {
  let out = '';
  let i = 0;
  let inQuote = false;

  while (i < typstMath.length) {
    const ch = typstMath[i]!;
    if (ch === '"') {
      out += ch;
      inQuote = !inQuote;
      i++;
      continue;
    }
    if (inQuote) {
      if (ch === '\\' && i + 1 < typstMath.length) {
        out += ch + typstMath[i + 1]!;
        i += 2;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    // Outside strings: neutralize stray bare `#` or `$`
    if (ch === '$' || ch === '#') {
      out += `"${ch}"`;
      i++;
      continue;
    }

    if (/[A-Za-z]/.test(ch)) {
      let end = i + 1;
      while (end < typstMath.length && /[A-Za-z]/.test(typstMath[end]!)) {
        end++;
      }
      const word = typstMath.slice(i, end);
      if (word.length >= 2 && !TYPST_KNOWN_MATH_IDENTIFIERS.has(word)) {
        out += `"${word}"`;
      } else {
        out += word;
      }
      i = end;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function isBalancedTypstMath(expr: string): boolean {
  let inQuote = false;
  let parens = 0;
  let brackets = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) {
      if (ch === '\\' && i + 1 < expr.length) i++;
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')') {
      parens--;
      if (parens < 0) return false;
    } else if (ch === '[') brackets++;
    else if (ch === ']') {
      brackets--;
      if (brackets < 0) return false;
    }
  }
  return !inQuote && parens === 0 && brackets === 0;
}

export function latexToTypstMath(latex: string, display: boolean): string {
  const clean = latex.trim();
  if (!clean) return '';
  try {
    const converted = quoteUnknownTypstMathIdentifiers(convertTexInner(clean));
    if (!converted) return '';
    if (!isBalancedTypstMath(converted)) {
      const escaped = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return display ? `$ "${escaped}" $` : `$"${escaped}"$`;
    }
    return display ? `$ ${converted} $` : `$${converted}$`;
  } catch {
    const escaped = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return display ? `$ "${escaped}" $` : `$"${escaped}"$`;
  }
}
