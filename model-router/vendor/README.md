# vendor/

Third-party files bundled with the extension so the canvas works offline.

## `three.module.min.js`

| | |
|---|---|
| Package | [`three`](https://www.npmjs.com/package/three) |
| Version | `0.180.0` |
| Source | `https://unpkg.com/three@0.180.0/build/three.module.min.js` |
| Companion | `three.core.min.js` (381,124 bytes) — imported by the module build, same source and version |
| Size | 338,908 bytes (module) + 381,124 bytes (core) |
| License | MIT |

Used by the **3D** tab of the model router canvas to draw the model landscape
(price × quality × speed). The extension serves this file over its own loopback
server as `GET /vendor/three.module.min.js`, and the tab imports it on demand the
first time it is opened. If the import fails the tab shows a short message and
points at the **Comparativa** tab, which carries the same data in 2D.

Nothing here is modified from the published build. To upgrade, re-download the
file from the URL above and update the version and size in this table.

## Integrity

`checksums.txt` pins the SHA-256 of every committed binary (one line per file,
`<sha256-hex>  <name>`, sha256sum style). The test
`model-router/test/vendor-checksums.test.mjs` recomputes each hash on every
`npm test` run and fails when a binary diverges from its pinned checksum, is
missing, or exists without an entry — so tampered or corrupted vendored files
cannot slip into the canvas silently.

After a legitimate refresh (re-downloading a new version from unpkg), update
both the table above and `checksums.txt` in the same change. Regenerate with:

```powershell
# PowerShell
Get-ChildItem model-router/vendor -Filter *.js | ForEach-Object {
    '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower(), $_.Name
} | Set-Content model-router/vendor/checksums.txt -Encoding utf8
```

```bash
# Node one-liner (LF line endings, lowercase hex)
node -e "const{createHash}=require('crypto');const{readFileSync,readdirSync,writeFileSync}=require('fs');const{join}=require('path');const d='model-router/vendor';writeFileSync(join(d,'checksums.txt'),readdirSync(d).filter(f=>f.endsWith('.js')).sort().map(f=>createHash('sha256').update(readFileSync(join(d,f))).digest('hex')+'  '+f).join('\n')+'\n')"
```
