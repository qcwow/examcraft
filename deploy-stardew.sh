#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "🔨 1/3 本地构建前端与轻量单文件后端..."
npm run build

echo "📦 2/3 同步产物至 stardew:/home/admin/examcraft ..."
ssh stardew "rm -rf /home/admin/examcraft/dist /home/admin/examcraft/._*"
COPYFILE_DISABLE=1 tar -czf - Dockerfile docker-compose.yml server/package.prod.json server/tessdata dist dist-server \
  | ssh stardew "tar -xzf - -C /home/admin/examcraft"

echo "🚀 3/3 重建并启动容器..."
ssh stardew "cd /home/admin/examcraft && docker compose up -d --build && docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"
echo "✅ 部署完成！"
