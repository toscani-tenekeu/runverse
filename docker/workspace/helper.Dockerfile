# Root helper the API runs for workspace disk quotas (XFS project quotas). No network, nothing else.
FROM alpine:3.22
RUN apk add --no-cache xfsprogs-extra
