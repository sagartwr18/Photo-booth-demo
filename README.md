# AI Backdrop Photo Booth (Two-Screen Demo)

Two-screen interactive photo booth (`Phone Camera` ↔ `LED Screen Display`) with real-time AI background replacement, email capture, and QR code download/print.

## Run Locally

1. Connect Laptop & Phone to the same Wi-Fi.
2. Start the server:
   ```powershell
   npm start
   ```
3. Open `https://localhost:8445` on the LED screen laptop (`F` for fullscreen, `M` to toggle standee frame / raw LED).
4. Open `https://<YOUR-PC-IP>:8445/phone` (printed in terminal) on the phone and tap **Start Camera**.

## Deploy on Render

1. Push `Project_2` to a GitHub repository.
2. In Render, click **New → Web Service** and connect the repository.
3. Configure:
   - **Root Directory**: `Project_2` (leave blank if `Project_2` is the repo root)
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
4. Optional Environment Variables (in Render **Environment** tab):
   - `EMAIL_API_KEY`, `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME` (for Brevo email delivery; omit to run in QR-only mode)
   - `PUBLIC_BASE_URL` (optional; Render's `https://<your-app>.onrender.com` host is auto-detected)
5. Deploy! Open:
   - LED Screen: `https://<your-app>.onrender.com/?room=booth1`
   - Mobile Camera: `https://<your-app>.onrender.com/phone?room=booth1`
   *(Using `?room=booth1` pairs the two screens even if the laptop and phone are on different networks. On the same Wi-Fi, `?room=...` is optional.)*

## Customize Backdrops

- Replace `public/backgrounds/bg1.jpg` and `public/backgrounds/bg2.jpg` with your own portrait images.
- Add an optional `public/idle.mp4` for a custom idle video on the LED screen.
