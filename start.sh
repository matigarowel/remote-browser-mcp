#!/bin/bash
set -e

PROFILE_DIR="${BROWSER_PROFILE_DIR:-/app/dist/.browser-profile}"
for lock in SingletonLock SingletonSocket SingletonCookie; do
  lock_path="$PROFILE_DIR/$lock"
  if [ -L "$lock_path" ]; then
    echo "Removing stale Chromium profile link: $lock"
    rm -f "$lock_path"
  fi
done

export DISPLAY=:99

echo "Starting Playwright browser service..."

if [ "${BROWSER_VNC_ENABLED:-true}" = "true" ]; then

  echo "Checking Xvfb display ${DISPLAY}..."

  if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    echo "X server already running on ${DISPLAY}. Reusing it."

  else
    echo "No active X server found."

    # Check for an existing Xvfb process before touching locks.
    if pgrep -f 'Xvfb :99' >/dev/null 2>&1; then
      echo "Xvfb process exists but display is not responding."
      echo "Check the Xvfb process before restarting."
      exit 1
    fi

    # Remove stale lock files only if no Xvfb process exists.
    if [ -f /tmp/.X99-lock ]; then
      echo "Removing stale Xvfb lock..."
      rm -f /tmp/.X99-lock
    fi

    if [ -S /tmp/.X11-unix/X99 ]; then
      echo "Removing stale X11 socket..."
      rm -f /tmp/.X11-unix/X99
    fi

    echo "Starting Xvfb on ${DISPLAY}..."

    Xvfb :99 \
      -screen 0 1280x720x24 \
      +extension RANDR \
      -nolisten tcp &

    XVFB_PID=$!

    READY=false

    for i in $(seq 1 30); do
      if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
        READY=true
        break
      fi

      if ! kill -0 "$XVFB_PID" 2>/dev/null; then
        echo "Xvfb exited unexpectedly."
        exit 1
      fi

      sleep 1
    done

    if [ "$READY" != "true" ]; then
      echo "Xvfb failed to become ready."
      exit 1
    fi
  fi

  echo "Starting x11vnc..."

  x11vnc \
    -display "$DISPLAY" \
    -rfbport 5900 \
    -forever \
    -shared \
    -localhost \
    -nopw &

  echo "Waiting for VNC server..."

  VNC_READY=false

  for i in $(seq 1 30); do
    if bash -c 'echo > /dev/tcp/127.0.0.1/5900' >/dev/null 2>&1; then
      VNC_READY=true
      break
    fi

    sleep 1
  done

  if [ "$VNC_READY" != "true" ]; then
    echo "VNC server failed to start."
    exit 1
  fi

  echo "Starting noVNC WebSocket proxy..."

  websockify \
    --web=/usr/share/novnc/ \
    6080 \
    localhost:5900 &

fi

echo "Starting headed Playwright API..."

exec node dist/server.js