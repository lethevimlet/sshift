# A throwaway computer with systemd for `npm run test:all service`
FROM node:22-trixie-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends systemd openssh-server procps sudo && \
    rm -rf /var/lib/apt/lists/* && \
    useradd -m -s /bin/bash tester && \
    echo 'tester ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/tester

# Docker mounts the container's own cgroups read-only, but systemd manages them.
CMD ["sh", "-c", "mount -o remount,rw /sys/fs/cgroup && exec /lib/systemd/systemd"]
