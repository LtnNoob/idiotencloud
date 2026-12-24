FROM node:22-slim AS build
WORKDIR /app
# Lockfile = genau das, was gebaut und getestet wird. Auf dem neuesten Stand hält sie die Pipeline (Job pakete-nachziehen,
# jede Nacht) – siehe docs/CI.md; `npm ci` bricht ab, wenn package.json und Lockfile nicht zusammenpassen.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
# Attrappen-Tests laufen beim Bauen (mit OIDC_ISSUER); Echt-Tests nur über tools/real-test.sh
RUN npm run build && OIDC_ISSUER=https://auth.wolke.example/realms/idiotencloud npm test && rm -rf dist/test dist/test-real

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# Assistent: opencode (neueste Version) je Benutzer als eigener Prozess; ohne ASSISTANT_OPENCODE_BIN bleibt er aus.
# /usr/local/bin/opencode legt npm selbst an; der Dateiname im Paket wechselt (1.19.5: bin/opencode.exe auch unter
# Linux), deshalb kein eigener Link, sondern Bau bricht ab, wenn das Programm nicht startet.
# "Claude (eigenes Abo)": das echte, unveränderte Claude Code (neueste Version), je Person mit ihrer eigenen Anmeldung im
# eigenen HOME (assistant/claude-account.ts). Die Anmeldung braucht ein Pseudo-Terminal: util-linux `script` (Debian-
# Grundsystem). Eingeschaltet erst mit ASSISTANT_CLAUDE_BIN=/usr/local/bin/claude in der Bereitstellung (bewusst nicht hier).
# WERKZEUG_STAND setzt die Pipeline auf die gerade aktuellen Versionsnummern (tools/ci/bauen.sh): neue Version -> diese
# Schicht wird neu gebaut; sonst kommt sie unverändert aus dem Zwischenspeicher.
ARG WERKZEUG_STAND=unbekannt
RUN echo "Werkzeuge: $WERKZEUG_STAND" && npm install -g --no-audit --no-fund opencode-ai@latest @anthropic-ai/claude-code@latest && npm cache clean --force \
 && HOME=/tmp/oc /usr/local/bin/opencode --version && HOME=/tmp/cc DISABLE_AUTOUPDATER=1 /usr/local/bin/claude --version \
 && script --version && rm -rf /tmp/oc /tmp/cc
ENV ASSISTANT_OPENCODE_BIN=/usr/local/bin/opencode ASSISTANT_DATA_DIR=/var/lib/igraph/assistant
COPY --from=build /app/dist ./dist
RUN mkdir -p /var/lib/igraph/assistant /var/lib/igraph/mail-upload && chown -R node:node /var/lib/igraph
# Läufer (assistant/laeufer.ts, docs/ASSISTENT.md): dasselbe Image mit anderem Startbefehl in einem eigenen Container
# (deploy/rz/docker-compose.yml, Dienst laeufer) – dort, nicht im Container der Graph, laufen opencode und Claude Code im
# Betrieb, je Person unter eigener uid. Sein Datenverzeichnis gehört root (0711): Personen kommen hindurch, sehen aber die
# Liste nicht. `env -C` und `prlimit` braucht er für den Start unter fremder uid – fehlen sie, bricht der Bau hier ab.
RUN mkdir -p /var/lib/laeufer && chmod 0711 /var/lib/laeufer && /usr/bin/env -C / /usr/bin/prlimit --nproc=512:512 -- /bin/true
USER node
EXPOSE 8080
# /healthz: lebt; Bereitschaft (SQL Server, JWKS) prüft der Orchestrator über /readyz
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.js"]
