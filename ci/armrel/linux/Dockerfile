# Build userspace for the Linux ARM64 release: AlmaLinux 8 (glibc 2.28), the same floor as the x86_64 release.
FROM almalinux:8
ARG TOOLCHAIN
ARG MSRV
RUN dnf -y install gcc-toolset-14-gcc gcc-toolset-14-binutils binutils git python3.12 python3.12-pip tar xz gzip diffutils findutils which ca-certificates \
 && dnf clean all
# The packager takes the build interpreter's license from lib/pythonX.Y; a 64-bit AlmaLinux installs it under lib64.
RUN install -D -m 0644 /usr/lib64/python3.12/LICENSE.txt /usr/lib/python3.12/LICENSE.txt
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none \
 && /opt/cargo/bin/rustup toolchain install "$TOOLCHAIN" --profile minimal --component llvm-tools \
 && /opt/cargo/bin/rustup target add --toolchain "$TOOLCHAIN" x86_64-unknown-linux-musl aarch64-unknown-linux-musl \
 && /opt/cargo/bin/rustup toolchain install "$MSRV" --profile minimal \
 && chmod -R a+rX /opt/rustup /opt/cargo
