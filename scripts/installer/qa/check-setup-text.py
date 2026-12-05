"""Check the Windows setup texts (src-tauri/installer/installer-hooks.nsh): the welcome page names no beta or
internal-testing build, and still has its title and text. Run: python scripts/installer/qa/check-setup-text.py"""
import pathlib, re, sys

NSH = pathlib.Path(__file__).resolve().parents[3] / 'src-tauri' / 'installer' / 'installer-hooks.nsh'


def problems(text):
    out = []
    for key in ('MUI_WELCOMEPAGE_TITLE', 'MUI_WELCOMEPAGE_TEXT', 'MUI_FINISHPAGE_TITLE', 'MUI_FINISHPAGE_TEXT'):
        m = re.search(r'^!define ' + key + r' "(.*)"$', text, re.M)
        if not m:
            out.append(f'{key} is missing')
        elif re.search(r'\bbeta\b|internal testing', m.group(1), re.I):
            out.append(f'{key} still says beta or internal testing: {m.group(1)[:60]}')
    return out


if __name__ == '__main__':
    p = problems(NSH.read_text(encoding='utf-8'))
    print('\n'.join(p) if p else 'setup texts ok')
    sys.exit(1 if p else 0)
