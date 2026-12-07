# Multiplayer Collaboration service

## Variables

| Variable name                      | Description                                     | Required | Default                                       |
|------------------------------------|-------------------------------------------------|----------|-----------------------------------------------|
| `API_PREFIX`                       | App http uri prefix. Ex.: `/v1`                  |   ✘      | `/api/v0`                                     |
| `REDIS_EVENT_STREAM_KEY`           | Redis stream the API service publishes events to. Must be the same in the API, collaboration and radar services |   ✘      | `multiplayer:events`                          |
| `REDIS_EVENT_STREAM_GROUP`         | Consumer group this service reads the stream as |   ✘      | `collaboration`                               |
| `EVENT_PUSH_MAX_AGE_MS`            | An event older than this is not pushed to the clients |   ✘      | `60000`                                       |
| `INTERNAL_API_SERVICE_URI`         | Internal base URI for multiplayer-api-service    |   ✘      | `http://localhost:3001/internal/v0/api`       |
| `PORT`                             | App listen http port. Ex.: `3000`               |   ✘      | 3000                                          |
| `HTTP_HOST`                        | App listen http host. Ex.: `127.0.0.1`          |   ✘      | 0.0.0.0                                       |
| `SWAGGER_ENABLED`                  | Enable Swagger                                  |   ✘      | `false`                                       |
| `CORS_DOMAIN`                      | Cors domain                                     |   ✘      | `*`                                           |
| `API_SERVICE_URI`                  | api service url                                 |   ✘      | `http://localhost:3000/v0/api`                |
| `INTERNAL_GIT_SERVICE_URI`         | internal git service url                        |   ✘      | `http://localhost:3000/internal/v0/git`       |
| `INTERNAL_VERSION_SERVICE_URI`     | internal version service url                    |   ✘      | `http://localhost:3000/internal/v0/version`   |
| `VERSION_SERVICE_URI`              | version service url                             |   ✘      | `http://localhost:3000/v0/version`            |
