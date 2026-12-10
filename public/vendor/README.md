# Vendored libraries (no CDN at runtime)

- `three/three.module.js`: three@0.160.0 `build/three.module.min.js` (MIT, see `three/LICENSE`)
- `three/addons/...`: the three@0.160.0 `examples/jsm` files tv.html imports (EffectComposer, ShaderPass, UnrealBloomPass, OutputPass, BufferGeometryUtils, RoundedBoxGeometry) and their deps
- `qrcode/qrcode.js`: qrcode-generator@1.4.4 (MIT)
- `base-account.js`: @base-org/account@2.6.0 (Apache-2.0) bundled to one ESM file:
  `echo "export { createBaseAccountSDK } from '@base-org/account';" > entry.js && npx esbuild entry.js --bundle --format=esm --platform=browser --minify --target=es2020 --define:process.env.NODE_ENV='"production"' --define:global=globalThis --outfile=base-account.js`
