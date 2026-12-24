FROM mcr.microsoft.com/playwright:v1.63.0-noble

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ffmpeg xvfb x11vnc novnc websockify x11-utils x11-xserver-utils && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./

RUN npm ci

COPY server.ts novnc.ts laya-mcp.ts browser-mcp-tools.ts element-suggestions.ts tsconfig.json ./
COPY browser-core ./browser-core
COPY laya-core ./laya-core
COPY public ./public
RUN npm run build

COPY start.sh ./
COPY public/bare-vnc.html /usr/share/novnc/browser.html
RUN cp dist/public/bare-vnc.js /usr/share/novnc/bare-vnc.js
COPY novnc-custom.css /tmp/novnc-custom.css
# COPY rfb.js /usr/share/novnc/core/rfb.js

RUN cat /tmp/novnc-custom.css >> /usr/share/novnc/app/styles/base.css && \
    sed -i "s/document.getElementById('noVNC_fullscreen_button')/document.getElementById('noVNC_fullscreen_button') || { classList: { remove() {}, add() {} }, addEventListener() {} }/" /usr/share/novnc/app/ui.js && \
    sed -i "s/document.getElementById(\"noVNC_fullscreen_button\")/document.getElementById(\"noVNC_fullscreen_button\") || { classList: { remove() {}, add() {} }, addEventListener() {} }/" /usr/share/novnc/app/ui.js && \
    rm /tmp/novnc-custom.css

RUN chmod +x start.sh

EXPOSE 3001 6080

CMD ["./start.sh"]