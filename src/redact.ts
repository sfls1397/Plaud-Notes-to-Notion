const SECRET_PATTERN =
  /(PLAUD_API_TOKEN\s*[=:=]\s*)([^\s"',}]+)|(X-Amz-(?:Security-Token|Signature|Credential)=)([^\s&"']+)|(code=)([^\s&"']+)|(\bNOTION_TOKEN(?:_[A-Z0-9_]+)?\s*[=:=]\s*)([^\s"',}]+)|(\b(?:OPENAI|ANTHROPIC)_API_KEY(?:_[A-Z0-9_]+)?\s*[=:=]\s*)([^\s"',}]+)|(Bearer\s+)([A-Za-z0-9._\-+=/]+)|((?:access_token|refresh_token)\s*[=:]\s*["']?)([^"'\s,}]+)|(sk-[A-Za-z0-9_-]{16,})|(ntn_[A-Za-z0-9]+)|(secret_[A-Za-z0-9]+)/gi;

const AUTHORIZATION_PATTERN =
  /((?:authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:(?:Bearer|Basic|Token|Api-?Key)\s+(?:[\w-]+\s*=\s*(?=\\*["'](?:\[REDACTED\]|[^"'\s,}\]\\]|\\+(?![\\"']))+\\*["']))?(?:\\*["'])?)?|\bToken\s+token\s*=\s*(?:\\*["'])?))((?:[^"'\s\\]|\\+(?![\\"']))+)/gi;

const AUTHORIZATION_HEADER =
  /authorization(?:\\*["'])?\s*[:=]\s*(\\*["'])?(?:(?:Bearer|Basic|Token|Api-?Key|(?<parameterScheme>Digest|OAuth|Signature|AWS4-HMAC-SHA256|[\w.-]+(?=[ \t]+(?!authorization[ \t]*=)[\w*-]+[ \t]*=)))\s+)?|\bToken\s+(?=token\s*=)/gi;
const NAME_BEFORE_QUOTE = /[\w*-]+\s*=\s*(?=\\*["'])/y;
const SPACED_PARAMETER = /[\w*-]+(?:[ \t]+=[ \t]*|=[ \t]+)/y;
const OPENING_QUOTE = /\\*["']/y;
const NEXT_PARAMETER = /\s*,\s*[\w*-]+\s*=\s*/y;
const BARE_VALUE = /(?:[^"'\s\\,]|,(?!\s*[\w*-]+\s*=)|\\+(?![\\"']))+/y;
const OPENS_NESTED_VALUE = /[\w"'+/=~*$-]/y;
const PARAMETER_NAME =
  /^(?:token|access_token|refresh_token|nonce|cnonce|realm|response|signature|username|opaque|uri|api[_-]?key|key|secret|credential|oauth_\w+)\s*=/i;
const BEARER_QUOTED_PARAMETER = /\bBearer\s+(?:token|access_token|refresh_token|signature|api[_-]?key|key|secret|credential)[ \t]*=[ \t]*(\\*["'])/gi;
const PARAMETERS_AFTER_SCHEME =
  /(\bBearer[ \t]+\[REDACTED\](?:[ \t]*=[ \t]*)?(?=\\*["']))|authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?!(?:Bearer|Basic|Token|Api-?Key)\s)(?:\[REDACTED\]|[\w-]+)[ \t]+(?=[\w*-]+(?:[ \t]*=[ \t]*\\*["']|=[^\s"',\\]*,\s*[\w*-]+=))/gi;
const NOT_A_SECRET = /^(?:(?:token|access_token|refresh_token|nonce|signature|response|username|realm|key)\s*=|Digest|OAuth|Signature|AWS4-HMAC-SHA256)$/i;

function matchAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}

function closingQuote(text: string, from: number, quote: string): { valueEnd: number; after: number; closed: boolean } {
  const mark = quote.slice(-1);
  const depth = quote.length - 1;
  let slashes = 0;
  let at = from;
  for (; at < text.length && text[at] !== "\n" && text[at] !== "\r"; at++) {
    if (text[at] === "\\") {
      slashes++;
      continue;
    }
    if (text[at] === mark && slashes >= depth && (slashes - depth) % (2 * depth + 2) === 0) {
      return { valueEnd: at - depth, after: at + 1, closed: true };
    }
    slashes = 0;
  }
  return { valueEnd: at, after: at, closed: false };
}

function matchesAt(pattern: RegExp, text: string, at: number): boolean {
  pattern.lastIndex = at;
  return pattern.test(text);
}

function replaceSpans(text: string, spans: Array<[number, number]>): string {
  let out = "";
  let copied = 0;
  let open: [number, number] | null = null;
  const flush = () => {
    if (!open) return;
    out += `${text.slice(copied, open[0])}[REDACTED]`;
    copied = open[1];
  };
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (open && from <= open[1]) {
      open[1] = Math.max(open[1], to);
    } else {
      flush();
      open = [from, to];
    }
  }
  flush();
  return out + text.slice(copied);
}

function credentialHider(text: string) {
  const hidden: Array<[number, number]> = [];
  const hide = (from: number, to: number) => {
    if (to > from) hidden.push([from, to]);
  };
  const hideValue = (at: number, startsWithParameters = false): { end: number; isParameter: boolean } => {
    const name = matchAt(NAME_BEFORE_QUOTE, text, at);
    const quote = matchAt(OPENING_QUOTE, text, at + name.length);
    if (quote) {
      const from = at + name.length + quote.length;
      const { valueEnd, after, closed } = closingQuote(text, from, quote);
      const keepName = !name || (closed && PARAMETER_NAME.test(name));
      hide(keepName ? from : at, keepName ? valueEnd : after);
      return { end: after, isParameter: name !== "" };
    }
    const spacedParameter = startsWithParameters ? matchAt(SPACED_PARAMETER, text, at) : "";
    const bare = matchAt(BARE_VALUE, text, at + spacedParameter.length);
    const end = at + spacedParameter.length + bare.length;
    hide(at, end);
    return { end, isParameter: Boolean(spacedParameter) || /^[\w*-]+=(?!=)/.test(bare) };
  };
  const hideCredential = (at: number, options: { startsWithParameters?: boolean; listFollows?: boolean } = {}): number => {
    const first = hideValue(at, options.startsWithParameters);
    let end = first.end;
    while (first.isParameter || options.listFollows) {
      const next = matchAt(NEXT_PARAMETER, text, end);
      if (!next) break;
      end = hideValue(end + next.length).end;
    }
    return end;
  };
  return { hide, hideCredential, redacted: () => replaceSpans(text, hidden) };
}

function redactAuthorization(text: string): string {
  const { hide, hideCredential, redacted } = credentialHider(text);
  for (const found of text.matchAll(AUTHORIZATION_PATTERN)) {
    const [whole, prefix = "", value = ""] = found;
    if (!NOT_A_SECRET.test(value)) hide(found.index + prefix.length, found.index + whole.length);
  }
  const hideQuotedHeader = (at: number, quote: string): number => {
    const { valueEnd, after, closed } = closingQuote(text, at, quote);
    if (closed && matchesAt(OPENS_NESTED_VALUE, text, after)) return hideCredential(at);
    hide(at, valueEnd);
    return after;
  };

  AUTHORIZATION_HEADER.lastIndex = 0;
  for (let header = AUTHORIZATION_HEADER.exec(text); header; header = AUTHORIZATION_HEADER.exec(text)) {
    const at = header.index + header[0].length;
    AUTHORIZATION_HEADER.lastIndex = header[1] ? hideQuotedHeader(at, header[1]) : hideCredential(at, { startsWithParameters: Boolean(header.groups?.parameterScheme) });
  }
  return redacted();
}

function redactLeftoverParameters(original: string, redactedOnce: string): string {
  const { hideCredential, redacted } = credentialHider(redactedOnce);
  const eatenQuotes = new Set(Array.from(original.matchAll(BEARER_QUOTED_PARAMETER), (found) => found[1]));
  for (const found of redactedOnce.matchAll(PARAMETERS_AFTER_SCHEME)) {
    const at = found.index + found[0].length;
    if (found[1] && !eatenQuotes.has(matchAt(OPENING_QUOTE, redactedOnce, at))) continue;
    hideCredential(at, { listFollows: Boolean(found[1]) });
  }
  return redacted();
}

export function redactSecrets(text: string): string {
  if (!text) {
    return text;
  }
  const labeled = text
    .replace(SECRET_PATTERN, (full, a, _b, c, _d, e, _f, g, _h, i, _j, k, _l, m) => {
      if (a) return `${a}[REDACTED]`;
      if (c) return `${c}[REDACTED]`;
      if (e) return `${e}[REDACTED]`;
      if (g) return `${g}[REDACTED]`;
      if (i) return `${i}[REDACTED]`;
      if (k) return `${k}[REDACTED]`;
      if (m) return `${m}[REDACTED]`;
      return "[REDACTED]";
    });
  const hidden = redactAuthorization(labeled).replace(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]");
  return redactLeftoverParameters(text, hidden);
}

export function looksLikeSecret(value: string): boolean {
  return /sk-[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9]{8,}|secret_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._\-]{20,}|eyJ[A-Za-z0-9_-]{20,}\./.test(
    value
  );
}

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return redactSecrets(err.message);
  }
  return redactSecrets(String(err));
}
