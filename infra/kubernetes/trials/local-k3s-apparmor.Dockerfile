ARG K3S_IMAGE
FROM docker.io/library/alpine:3.22.5@sha256:14358309a308569c32bdc37e2e0e9694be33a9d99e68afb0f5ff33cc1f695dce AS apparmor
RUN apk add --no-cache apparmor=3.1.7-r4 apparmor-profiles=3.1.7-r4 libintl=0.24.1-r0 \
 && cp -a /etc/apparmor.d /out-apparmor.d \
 && install -D -m 0755 /sbin/apparmor_parser /out/sbin/apparmor_parser \
 && for loader in /lib/ld-musl-*.so.1; do install -D -m 0755 "$loader" "/out$loader"; done \
 && install -D -m 0644 /usr/lib/libintl.so.8 /out/usr/lib/libintl.so.8

FROM ${K3S_IMAGE}
COPY --from=apparmor /out/ /
COPY --from=apparmor /out-apparmor.d /etc/apparmor.d
ENV PATH="/sbin:${PATH}"
RUN ["/sbin/apparmor_parser", "--version"]
