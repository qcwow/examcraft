#!/bin/bash
cd "$(dirname "$0")"

if [ ! -d "node_modules" ]; then
  echo "📦 首次运行，正在安装依赖..."
  npm install
fi

if [ ! -d "dist" ] || [ ! -f "dist-server/index.mjs" ]; then
  echo "🔨 正在构建前端与轻量后端..."
  npm run build
fi

echo "🚀 正在启动期末突击舱 (ExamCraft Studio)..."
(sleep 1 && open "http://127.0.0.1:3001") &
NODE_ENV=production HOST=127.0.0.1 PORT=3001 node --no-warnings dist-server/index.mjs
