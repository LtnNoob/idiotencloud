FROM node:22-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_OUTPUT=standalone
# Lockfile = genau das, was gebaut wird; nachgezogen wird sie jede Nacht von der Pipeline (docs/CI.md)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN node scripts/i18n-check.mjs && npx next build

FROM node:22-slim
WORKDIR /app
# Next.js meldet sonst Nutzungsdaten an Vercel
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# i18n/locales.ts liest die Sprachliste zur Laufzeit aus messages/
COPY --from=build /app/messages ./messages
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/signed-out').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
