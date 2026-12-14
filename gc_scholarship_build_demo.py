#!/usr/bin/env python3
"""Generate the dry-run page from the live one.

The demo is derived rather than hand-maintained so the two cannot drift:
regenerate after any change to scholarship.html and the rehearsal
always exercises exactly the code the students will get.

What it changes, and nothing else:
  * carries the demo key on every API call, which is what lets the server
    waive the window check (the key is verified server-side; the page just
    presents it)
  * a standing banner so nobody mistakes this for the live page
  * the Start Test button is always shown, whatever the countdown says

Run:  python3 gc_scholarship_build_demo.py [output_path]

The output path is optional; it defaults to scholarship-edom.html beside the live
page. The page is served from the same production domain as the real test and
serves the real questions, so the demo key is the only thing standing between a
curious student and the paper days early. The key is checked server-side and is
NEVER written into the generated file: this repository is public, so a key
committed here would be a published key. Open the page as
/scholarship-edom#k=<demo_key> instead.

The output path argument exists so the layout tests can build the page as a
throwaway fixture outside the repo: the test screen is only reachable without
waiting for 16 December by going through the demo start button.
"""
import re, sys, pathlib

SRC = pathlib.Path(__file__).resolve().parent / 'scholarship.html'
OUT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 \
      else SRC.parent / 'scholarship-edom.html'

s = SRC.read_text(encoding='utf-8')

def sub(old, new, why):
    global s
    if old not in s:
        sys.exit('build_demo: anchor missing (%s). Has the live page changed?' % why)
    s = s.replace(old, new, 1)

sub('<title>Scholarship Test — Testbook Global</title>',
    '<title>[DEMO] Scholarship Test — Testbook Global</title>', 'title')

sub('</style>', """
/* ---- dry-run only ---- */
#demo-bar{position:sticky;top:0;z-index:60;background:#7C3AED;color:#fff;
  padding:9px 14px;text-align:center;font-size:13px;font-weight:700;letter-spacing:.02em}
#demo-bar span{font-weight:400;opacity:.9}
@media (max-width:600px){#demo-bar{font-size:11.5px;padding:8px 10px}}
</style>""", 'demo bar css')

sub('<div class="screen active" id="s-landing">',
    """<div id="demo-bar">DEMO — INTERNAL DRY RUN
  <span>&nbsp;·&nbsp; the live page opens at 6:00 PM on Tue 16 Dec. Nothing here counts.</span></div>
<div id="demo-nokey" style="display:none;background:#B91C1C;color:#fff;padding:10px 14px;
  text-align:center;font-size:13px;font-weight:700">This link is missing its dry-run key.
  <span style="font-weight:400">Open the full link you were given, the part from
  <code>#k=</code> onwards included. A shortened copy of this address will not work.</span></div>

<div class="screen active" id="s-landing">""", 'demo bar markup')

# Say so plainly rather than letting the tester discover it as a mystery
# "not open" error from the server.
sub("applyWaLinks();",
    "applyWaLinks();\nif (!DEMO_KEY) $('demo-nokey').style.display = 'block';",
    'missing key notice')

# The key rides on every call; the server decides where it means anything.
sub("body: JSON.stringify(Object.assign({ action: action }, body || {}))",
    "body: JSON.stringify(Object.assign({ action: action, demo_key: DEMO_KEY }, body || {}))",
    'api demo key')

# The key is NEVER written into this file. It is read from the URL fragment
# (#k=...), which browsers do not send to the server and Cloudflare therefore
# never logs. This repository is public: a key committed here is a published
# key, and while the dry run is enabled a published key hands anyone the whole
# paper. Open the page as  /scholarship-edom#k=<the demo_key from config>.
# The fragment is left in the address bar on purpose, so that URL stays a
# working link: a phone that reopens the page in a fresh webview has no
# sessionStorage to fall back on.
sub("var WA_URL = 'https://chat.whatsapp.com/Ho92fbDgoMA7fCVTBNpgh0';",
    "var WA_URL = 'https://chat.whatsapp.com/Ho92fbDgoMA7fCVTBNpgh0';\n"
    "var DEMO_KEY = (function () {\n"
    "  var m = /(?:^|[#&])k=([A-Za-z0-9_-]{8,80})/.exec(location.hash || '');\n"
    "  // The fragment in the address bar wins, and it is LEFT THERE. Stripping\n"
    "  // it bought nothing -- a fragment never reaches the server either way --\n"
    "  // and it cost the thing that matters on a phone: once stripped, the URL\n"
    "  // on screen is no longer a working link, so a refresh in a new webview, a\n"
    "  // bookmark, or a tap from a chat app lands on a page with no key at all.\n"
    "  // sessionStorage is now only a fallback for a tab that lost the hash.\n"
    "  if (m) {\n"
    "    try { sessionStorage.setItem('gcb_dry_key', m[1]); } catch (e) {}\n"
    "    return m[1];\n"
    "  }\n"
    "  try { return sessionStorage.getItem('gcb_dry_key') || ''; } catch (e) { return ''; }\n"
    "})();   // dry-run only; absent from the live page",
    'demo key constant')

# The countdown still runs for real; the button simply ignores it.
sub("""  $('start-zone').style.display = (live && !done) ? 'block' : 'none';""",
    """  $('start-zone').style.display = 'block';          // DEMO: always available
  $('btn-start-test').textContent = 'START TEST (DEMO)';
  $('start-note').innerHTML = 'Demo mode \\u2014 this button ignores the countdown. '
    + 'On the live page it appears only at 6:00 PM on 16 December.';
  // A demo attempt is wiped and re-run server-side, so the same number can
  // go round again. Showing the live page's "already taken" lock here would
  // tell a tester the opposite of what will actually happen, so the form
  // stays put and the lock panel is suppressed.
  done = false;""",
    'always-on start button')

OUT.write_text(s, encoding='utf-8')
print('wrote %s (%d lines)' % (OUT, len(s.splitlines())))
