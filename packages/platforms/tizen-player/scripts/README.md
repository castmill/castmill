# tizen-player scripts

- `package-wgt.cjs` (`yarn package`) signs `dist/` into
  `build/CastmillPlayer.wgt` with the Tizen Studio CLI (`tizen`, or the path
  in `TIZEN_CLI`) and the certificate profile named by
  `TIZEN_SECURITY_PROFILE`, then writes `build/sssp_config.xml`. It fails
  when `dist/config.xml` is missing or its version differs from
  `package.json`.
- `sssp-config.cjs [wgt]` (`yarn sssp-config`) writes `sssp_config.xml` next
  to a widget (default `build/CastmillPlayer.wgt`) with the `package.json`
  version and the widget size. The SSSP URL Launcher installs the widget from
  the same folder when the version changes.
