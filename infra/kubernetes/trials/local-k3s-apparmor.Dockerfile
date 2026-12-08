ARG K3S_IMAGE
# AppArmor 4 parser: the builder profile's userns rule needs abi 4.0, which 3.x rejects.
FROM docker.io/library/alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS apparmor
RUN apk add --no-cache apparmor=4.1.7-r1 apparmor-profiles=4.1.7-r1 libintl=1.0-r0 \
 && cp -a /etc/apparmor.d /out-apparmor.d \
 && install -D -m 0644 /etc/apparmor/parser.conf /out/etc/apparmor/parser.conf \
 && install -D -m 0755 /sbin/apparmor_parser /out/sbin/apparmor_parser \
 && for loader in /lib/ld-musl-*.so.1; do install -D -m 0755 "$loader" "/out$loader"; done \
 && install -D -m 0644 /usr/lib/libintl.so.8 /out/usr/lib/libintl.so.8

FROM ${K3S_IMAGE}
COPY --from=apparmor /out/ /
COPY --from=apparmor /out-apparmor.d /etc/apparmor.d
ENV PATH="/sbin:${PATH}"
RUN ["/sbin/apparmor_parser", "--version"]
# Without parser.conf the parser still exits 0 but warns about it on stderr, and the node's profile loader fails on that warning.
RUN ! /sbin/apparmor_parser --skip-kernel-load --skip-cache --preprocess /etc/apparmor.d/tunables/global 2>&1 | grep -q parser.conf
