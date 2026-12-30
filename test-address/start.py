"""The list of galleries on the test address, from the JSON on stdin."""
import html, json, re, sys

rows = []
for g in json.loads(sys.stdin.read() or "[]") or []:
    link = re.sub(r"^https?://[^/]+", "", g["link"] or "")
    if link.startswith("/"):
        rows.append(f'<a href="{html.escape(link, True)}">{html.escape(g["name"])}<span>{(g["date"] or "")[:10]}</span></a>')
print("""<!doctype html><html lang="ro"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Pagina nouă de client (test)</title><style>
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--ink:#1d1d1f;--soft:#6e6e73;--line:rgba(0,0,0,.08)}
@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--ink:#f5f5f7;--soft:#98989d;--line:rgba(255,255,255,.1)}}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.45 -apple-system,system-ui,sans-serif}
main{max-width:560px;margin:0 auto;padding:44px 16px 60px}h1{margin:0 4px 6px;font-size:32px;letter-spacing:-.025em;line-height:1.1}p{margin:0 4px 24px;color:var(--soft);font-size:15px}
div{background:var(--card);border-radius:20px;overflow:hidden}a{display:flex;justify-content:space-between;gap:16px;align-items:center;min-height:52px;padding:0 18px;color:inherit;text-decoration:none}
a+a{border-top:1px solid var(--line)}a:active,a:hover{background:var(--line)}span{color:var(--soft);font-size:14px;white-space:nowrap}</style>
<main><h1>Pagina nouă de client</h1><p>Doar pentru tine, prin Tailscale. Inimile de aici nu se salvează, iar clienții văd tot pagina veche.</p><div>""" + "".join(rows) + "</div></main></html>")
