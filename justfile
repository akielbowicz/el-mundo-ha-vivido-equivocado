dist:
    mkdir -p dist

install:
    npm install --silent

# Squint compiles to .squint-cache/, then esbuild bundles to dist/
bundle-js: install dist
	npx squint compile
	# Copy search as native JS module (no squint compile needed)
	cp src/search.js dist/search.mjs
	cp src/live-banner.js dist/live-banner.mjs
	cp src/live-schedule.js dist/live-schedule.mjs
	npx esbuild .squint-cache/core.mjs --bundle --outfile=dist/core.js --format=esm --platform=browser
	cp .squint-cache/index.html .squint-cache/404.html .squint-cache/style.css dist/ 2>/dev/null || true
	cp -r .squint-cache/images dist/ 2>/dev/null || true

build: bundle-js clean-org-pages
    node scripts/build-episodes.mjs
    node scripts/build-index.mjs
    node scripts/build-textos.mjs
    node scripts/build-epub.mjs
    node scripts/build-org-pages.mjs
    node scripts/build-show.mjs
    node scripts/build-stream-check.mjs
    cp resources/CNAME dist/
    node scripts/inject-player.mjs
    node scripts/build-sitemap.mjs
    node scripts/build-programa.mjs
    # Copy referenced materials assets
    cp -r materiales/raw dist/materiales/ 2>/dev/null || true

serve: install build
    npx serve dist -p 8080 --no-clipboard

watch: install
	npx squint watch &
	npx esbuild .squint-cache/core.mjs --bundle --outfile=dist/core.js --format=esm --platform=browser --watch &

# Validate HTML + reader-mode compatibility (pre-commit)
check-html: install build
    npx html-validate --config .htmlvalidate.json dist/index.html
    node scripts/check-reader-mode.mjs dist/index.html
    node scripts/check-reader-mode.mjs dist/episodios/index.html
    node scripts/check-reader-mode.mjs dist/textos/index.html

# Full a11y audit against built site (pre-push)
check-a11y: install
    node scripts/a11y-audit.mjs

# Check stream timer status and reset if stuck (--vm para la VM Oracle)
check-stream-timer *ARGS:
    ./scripts/check-stream-timer {{ARGS}}

# Traer la grabación desde la VM Oracle (también corre por timer los jueves 20:30)
pull-grabacion *ARGS:
    ./scripts/pull-grabacion {{ARGS}}

# Deployar scripts de grabación a la VM Oracle (sync + verificar timer + linger)
deploy-stream-vm:
    scp -q scripts/download-stream scripts/check-stream-timer oracle-stream:~/
    ssh oracle-stream "chmod +x ~/download-stream ~/check-stream-timer && bash -n ~/download-stream ~/check-stream-timer && systemctl --user daemon-reload && echo 'linger:' \$(loginctl show-user \$USER --property=Linger --value) && systemctl --user list-timers | grep --color=never download-stream"

# Download radio stream (default: 1h, use ARGS for --duration N --outdir DIR)
download-stream ARGS:
    ./scripts/download-stream {{ARGS}}

# Publish a recording as a GitHub Release: converts the WAV to MP3 V0 if
# needed, triggers the site redeploy (player appears with the release)
publish-episodio NUM="":
    ./scripts/publish-episodio {{NUM}}

# Transcribir la grabación de un programa: transcript con timestamps + cortes candidatos
# (NUM = número de episodio, ej: 013). Usa el audio de materiales/programas/.
transcribir-programa NUM="":
    node scripts/transcribir-programa.mjs --episode {{NUM}}

# Encolar la transcripción de un episodio (sin transcribir todavía)
transcripcion-enqueue NUM *ARGS:
    node scripts/transcripcion-queue.mjs enqueue --episode {{NUM}} {{ARGS}}

# Drenar la cola de transcripciones (lo corre el timer systemd cada 15 min)
transcripcion-run:
    node scripts/transcripcion-queue.mjs run

# Ver estado de la cola de transcripciones
transcripcion-status:
    node scripts/transcripcion-queue.mjs status

# Devolver a la cola los trabajos fallados
transcripcion-retry:
    node scripts/transcripcion-queue.mjs retry --all

# Instalar el timer systemd user que drena la cola (--uninstall para sacarlo)
install-transcripcion-timer *ARGS:
    ./scripts/install-transcripcion-timer {{ARGS}}

uninstall-transcripcion-timer:
    ./scripts/install-transcripcion-timer --uninstall

# Create a new texto from interactive prompts
new-texto:
    node scripts/new-texto.mjs

# Transcribe a book-image directory to sitio/textos/ via agentic CLI (skill transcribir-texto)
new-texto-ia DIR *ARGS:
    scripts/new-texto-ia {{DIR}} {{ARGS}}

# Verify a transcribed texto: deterministic checks + independent OCR cross-check
verify-texto TEXT DIR="":
    node scripts/verify-texto.mjs {{TEXT}} {{DIR}}

# Scaffold a numbered episode cover SVG (Inkscape/LLM-friendly layers)
new-cover NUM="":
    node scripts/new-cover.mjs {{NUM}}

# Validate EPUB files in dist/textos/ using epubcheck-ts
check-epub: build
    node scripts/check-epub.mjs

# Playwright smoke test against dist/ (serves pages, checks console/module errors)
check-js: build
    node scripts/check-js.mjs

# Run all checks
check: check-html check-a11y check-js check-epub check-tests

# Run unit tests for build pipeline logic
check-tests:
    node --test scripts/lib/utils.test.mjs scripts/lib/programa-audio.test.mjs scripts/lib/transcript-timing.test.mjs scripts/org-to-html.test.mjs scripts/check-dist-size.test.mjs src/search.test.mjs src/live-schedule.test.mjs

# Create a new episode from interactive prompts
new-episode:
    node scripts/new-episode.mjs

# Convert audio files to MP3 (V0 by default)
to-mp3 ARGS:
    ./scripts/to-mp3 {{ARGS}}

# Remove stale org-generated pages before rebuild
clean-org-pages:
    rm -rf dist/paginas/ dist/programa/ dist/sobre/ dist/contacto/ dist/_show/
    # Los .org de trabajo (cortes del programa) no se publican: sacar los que
    # hayan quedado generados en dist/materiales/programas/
    rm -rf dist/materiales/programas/

# Build grilla pages (HTML + PDF) from materiales/grillas/
build-show:
    node scripts/build-show.mjs

# Clean only the show output
clean-show:
    rm -rf dist/_show/

clean:
    rm -rf dist node_modules