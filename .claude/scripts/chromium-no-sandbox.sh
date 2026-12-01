#!/bin/sh
# CHROME_BIN pro karma testy (ironbean-jasmine, ironbean-react, ironbean-react-router).
# WorkMux session běží jako root a ChromeHeadless pod rootem bez --no-sandbox nenaběhne;
# karma.conf.js balíčků kvůli tomu neměníme, flag přidá tenhle wrapper.
for bin in chromium chromium-browser google-chrome google-chrome-stable; do
  if command -v "$bin" >/dev/null 2>&1; then
    exec "$bin" --no-sandbox "$@"
  fi
done
echo "chromium-no-sandbox: Chromium nenalezen (apt-get install -y chromium)" >&2
exit 127
