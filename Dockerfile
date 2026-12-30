FROM node:24-alpine

# Install poppler-utils (pdftoppm/pdfinfo) + Tesseract 5 OCR (Simplified Chinese + English)
RUN sed -i 's/dl-cdn.alpinelinux.org/mirrors.aliyun.com/g' /etc/apk/repositories \
    && apk add --no-cache poppler-utils tesseract-ocr tesseract-ocr-data-chi_sim tesseract-ocr-data-eng

WORKDIR /app

# Install ONLY the lightweight pure-JS backend runtime packages
COPY server/package.prod.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com

# Copy pre-built frontend static assets, single-file compiled backend & fast tessdata models
COPY dist ./dist
COPY dist-server ./dist-server
COPY server/tessdata ./tessdata

RUN mkdir -p /app/data/uploads

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV OMP_THREAD_LIMIT=1

EXPOSE 3001

CMD ["node", "--no-warnings", "--max-old-space-size=256", "dist-server/index.mjs"]
