# memory-proposer (Assertions REQ-05, REQ-13): a local CPU text-generation
# runtime, llama.cpp's HTTP server, serving one open-weights instruction
# model, with the model's license text beside its weights. Everything is
# baked in here, at build; nothing is fetched at runtime.
#
# Three stages, each on Memory's base image (python:3.12-slim), so the
# runtime's libraries match the image it runs in and the image's growth over
# Memory's base is what REQ-05's 6 GB ceiling reads (build brief I-49):
#
#   runtime-build  llama.cpp at a pinned release and commit, built for any
#                  x86-64 CPU (every CPU variant, chosen at load), without the
#                  web UI (whose build would download it), without HTTPS, and
#                  without the server's subprocess tools;
#   model          one shortlisted model (candidates.conf), named by the
#                  MODEL build argument, fetched and checked by
#                  fetch-model.sh;
#   final          the runtime, the model, its license text and the status
#                  reporter (reporter.py), which is the container's process.
#
# MODEL's default is the candidate Vertair ships. Gate G0 (proof.sh) builds
# each candidate by passing MODEL; the orchestrator sets the default to the
# candidate G0 picks.

ARG LLAMA_CPP_VERSION=v1.1.1
ARG LLAMA_CPP_COMMIT=1579b02545274244eb159d204218d8dfab37baf0

FROM python:3.12-slim AS runtime-build
ARG LLAMA_CPP_VERSION
ARG LLAMA_CPP_COMMIT
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# The tag names the release; the commit check makes a moved tag a build error.
RUN git init -q llama.cpp \
    && git -C llama.cpp fetch -q --depth 1 https://github.com/ggml-org/llama.cpp \
         "refs/tags/$LLAMA_CPP_VERSION:refs/tags/$LLAMA_CPP_VERSION" \
    && git -C llama.cpp checkout -q "$LLAMA_CPP_VERSION" \
    && test "$(git -C llama.cpp rev-parse HEAD)" = "$LLAMA_CPP_COMMIT"
RUN cmake -S llama.cpp -B build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=ON \
      -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON \
      -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
      -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF \
      -DLLAMA_SUBPROCESS=OFF -DLLAMA_OPENSSL=OFF -DLLAMA_CONNECT=OFF \
    && cmake --build build --target llama-server -j "$(nproc)" \
    && mkdir -p /out \
    && cp build/bin/llama-server /out/ \
    && find build -name '*.so*' -exec cp -P {} /out/ \; \
    && cp llama.cpp/LICENSE /out/LICENSE

FROM python:3.12-slim AS model
ARG MODEL=qwen3-4b-instruct-2507
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY candidates.conf fetch-model.sh /build/
COPY licenses/ /build/licenses/
RUN /build/fetch-model.sh "$MODEL" /opt/proposer/model

FROM python:3.12-slim
ARG LLAMA_CPP_VERSION
ARG LLAMA_CPP_COMMIT
# The CPU backends use OpenMP.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=runtime-build /out/ /opt/llama.cpp/
COPY --from=model /opt/proposer/model/ /opt/proposer/model/
COPY reporter.py decoding.json /opt/proposer/

ENV PYTHONUNBUFFERED=1 \
    LD_LIBRARY_PATH=/opt/llama.cpp \
    LLAMA_CPP_VERSION=$LLAMA_CPP_VERSION \
    LLAMA_CPP_COMMIT=$LLAMA_CPP_COMMIT

# 9400: the runtime's HTTP API; 9401: GET /status. Neither is published
# (docker-compose.yml): only memory-semantics, on the internal network,
# reaches them.
EXPOSE 9400 9401

CMD ["python", "/opt/proposer/reporter.py"]
