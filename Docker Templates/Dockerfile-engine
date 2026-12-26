# A project's container engine (Pull Request Verification REQ-08), built by the
# `engine` and `engine-disk` services that scripts/init-project.sh adds to each
# project's docker-compose.yml. It runs as the user 300000, and gives the
# containers in it the numbers 300001 to 365536: the host must use none of them.
FROM docker:29.10.2-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9
USER root
RUN apk add --no-cache setpriv e2fsprogs \
 && sed -i 's/^rootless:x:1000:1000:/rootless:x:300000:300000:/' /etc/passwd \
 && sed -i 's/^rootless:x:1000:/rootless:x:300000:/' /etc/group \
 && echo 'rootless:300001:65536' > /etc/subuid && echo 'rootless:300001:65536' > /etc/subgid \
 && chown -R 300000:300000 /home/rootless
COPY --chmod=0755 engine-entrypoint.sh engine-disk.sh /usr/local/bin/
ENTRYPOINT ["/usr/local/bin/engine-entrypoint.sh"]
CMD []
