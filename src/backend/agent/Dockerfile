# Agent server (POST /agent/chat, /agent/chat/stream, /agent/events, /agent/upload).
# Build context là src/backend, giống backend trong deploy/docker-compose.yml:
#   docker build -f src/backend/agent/Dockerfile src/backend
# Agent không import code backend, chỉ gọi backend qua HTTP (HAUTOML_BASE_URL). Context rộng hơn agent/ chỉ để
# chép thêm danh mục model assets/*.yml cho tool list_models - image tự đủ, không cần mount gì lúc chạy.
# agent/Dockerfile.dockerignore giới hạn context về agent/ + 3 file yml (không gửi .env, dữ liệu, code backend).
FROM python:3.12-slim

WORKDIR /app

COPY agent/requirements.txt /tmp/agent-requirements.txt
RUN pip install --no-cache-dir -r /tmp/agent-requirements.txt

# Danh mục model: model_catalog.py tìm ở <thư mục cha của agent>/assets = /app/assets.
COPY assets/classification.yml assets/regression.yml assets/time_series.yml /app/assets/

# Code nằm ở /app/agent để chạy được `python -m agent.server` như ngoài Docker.
COPY agent /app/agent

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    AGENT_HOST=0.0.0.0 \
    AGENT_PORT=9500

# Không chạy bằng root: agent chỉ ghi /tmp (file tạm upload) và /app/state (trạng thái theo dõi job), nên một
# user thường là đủ - lỗi RCE trong agent hay dependency không còn quyền root trong container.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin agent \
    && mkdir -p /app/state && chown agent /app/state
USER agent

EXPOSE 9500

CMD ["python", "-m", "agent.server"]
