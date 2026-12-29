import type { IUnicodeHandling, IUnicodeVersionProvider, Terminal } from "@xterm/xterm";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";

// The addon's tables lag the WebView's Unicode database. Look up the
// properties of a known wide emoji for missing pictographs, preserving
// the actual glyph in the buffer and the provider's joining rules.
function wideEmoji(provider: IUnicodeVersionProvider): IUnicodeVersionProvider {
  function lookup(code: number) {
    if (code < 0x1f300 || provider.wcwidth(code) !== 1) return code;
    const char = String.fromCodePoint(code);
    return /\p{Emoji_Presentation}/u.test(char) && /\p{Extended_Pictographic}/u.test(char) ? 0x1f600 : code;
  }
  return {
    version: provider.version,
    wcwidth: code => provider.wcwidth(lookup(code)),
    charProperties: (code, preceding) => provider.charProperties(lookup(code), preceding),
  };
}

export class TerminalUnicodeAddon extends UnicodeGraphemesAddon {
  override activate(term: Terminal) {
    // Intercept registration only for this addon; leave the host API intact.
    const api = term.unicode;
    const unicode: IUnicodeHandling = Object.create(api);
    unicode.register = provider => api.register(wideEmoji(provider));
    super.activate(Object.create(term, { unicode: { value: unicode } }));
  }
}
