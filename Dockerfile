FROM docker:28-cli AS docker-cli
FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git gosu openssh-client util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
RUN mkdir -p /app/data && chown -R 1000:1000 /app/data
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh
COPY server.mjs builds.mjs sessions.mjs worktrees.mjs workspace.mjs watchers.mjs sidecars.mjs sidecar-relay.mjs projects.mjs ./
COPY public ./public
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.mjs"]
