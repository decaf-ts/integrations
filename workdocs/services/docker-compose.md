# Docker Compose Service

[`DockerComposeService`](../../src/docker/DockerComposeService.ts) provides a
small Decaf service wrapper for local container orchestration with Docker Compose.

## When To Use It

Use it when you want a service object that can:

- validate a compose file before startup
- run `docker compose up`, `down`, `restart`, and `exec`
- poll a health endpoint until the containerized stack is ready
- fetch container logs and runtime status

## Typical Flow

1. Create the service.
2. Call `initialize({ composeFile, workingDir? })` (`workingDir` defaults to the
   compose file's directory).
3. Use `up()`, `waitForHealth()`, and other helpers as needed.

```ts
import { DockerComposeService } from "@decaf-ts/integrations/docker";

const service = new DockerComposeService();
await service.initialize({
  composeFile: "./docker-compose.yml",
  workingDir: ".",
});

await service.up(true); // detached by default
await service.waitForHealth("http://localhost:8080/health", {
  maxAttempts: 60,
  interval: 2000,
  requireOk: true,
});
```

## Operations

- `up(detached = true)`: start the compose stack (`-d` when detached).
- `down()`: stop the stack and remove volumes.
- `restart()`: restart the stack.
- `waitForHealth(url, { maxAttempts?, interval?, requireOk? }?)`: poll a URL
  until it responds (HTTP 2xx by default; set `requireOk: false` to accept any
  HTTP response, e.g. an emulator without a 2xx health endpoint) and throws
  `InternalError` after exhausting attempts.
- `execInContainer(containerName, command)`: run a command inside a container and
  return stdout.
- `getLogs(containerName?, tail = 100)`: retrieve logs.
- `isRunning(containerName)`: check the container status (`running` in
  `docker compose ps`).

## Notes

- The service validates that the compose file exists during initialization and
  throws `InternalError` otherwise.
- Health checks rely on `fetch` response status only.
- All operations run through the Decaf contextual logging flow.

## FAQ

- **Why does `initialize()` throw "compose file not found"?** Pass an existing
  path in `composeFile`; paths are resolved relative to the process cwd unless
  you set `workingDir`.
- **Can I target a specific container?** Yes: pass the compose service/container
  name to `execInContainer`, `getLogs`, and `isRunning`.
- **Do I need Docker running?** Yes. The wrapper shells out to
  `docker compose`; failures propagate as Decaf errors from the command helper.
