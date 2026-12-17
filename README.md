# Miliconfig — GitHub Deploy Center (TypeScript PWA)

[![PWA Ready](https://img.shields.io/badge/PWA-Ready-4cc38a?style=flat-square)](./public/manifest.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?style=flat-square)](./tsconfig.json)
[![React](https://img.shields.io/badge/React-18-61dafb?style=flat-square)](./package.json)
[![Vite](https://img.shields.io/badge/Vite-6-646cff?style=flat-square)](./vite.config.ts)
[![GitHub Pages](https://img.shields.io/badge/Deploy-GitHub%20Pages-141415?style=flat-square)](./.github/workflows/deploy.yml)

**Smart browser-based TypeScript PWA for auto-detecting project metadata, scanning sensitive files, and publishing source repositories & releases directly to GitHub — with zero backend servers.**

---

## ویژگی‌ها (فارسی)

- **تشخیص خودکار پروژه (Project Intelligence):** استخراج خودکار نام مخزن، نسخه، تگ، شاخه اصلی، استک فنی، توضیحات و یادداشت‌های Release از فایل‌های `package.json`، `pubspec.yaml`، `Cargo.toml`، `pyproject.toml`، `build.gradle(.kts)`، `wrangler.toml`، `composer.json`، `go.mod`، `manifest.json`، `README.md` و `CHANGELOG.md`.
- **پشتیبانی از ZIP، پوشه و فایل‌های تکی:** پردازش کامل داخل مرورگر بدون ارسال کد به سرور واسط.
- **اسکنر امنیتی پیش از انتشار:** شناسایی خودکار `.env`، کلیدهای خصوصی و توکن‌های هاردکدشده (`ghp_`، `sk-`، `AKIA`، `PRIVATE KEY`) با حذف یک‌کلیکی.
- **ساخت مخزن جدید و به‌روزرسانی مخزن موجود:** ثبت Commit روی تاریخچه قبلی مخزن، مدیریت Tag/Release و اجرای دستی GitHub Actions.
- **PWA قابل نصب و آماده انتشار روی GitHub Pages:** همراه با Service Worker، Manifest و ورک‌فلو خودکار Node 22.

## Quickstart

### Local / Desktop
```bash
npm install
npm run dev
```

### Production Build & Typecheck
```bash
npm run typecheck
npm run test
npm run build
```

### Android Termux
```bash
chmod +x setup-termux.sh
./setup-termux.sh
```

## GitHub Pages Deployment

1. Push this repository to GitHub (branch `main`).
2. Open **Settings > Pages > Build and deployment > Source** and choose **GitHub Actions**.
3. The included `.github/workflows/deploy.yml` workflow automatically runs `npm run typecheck`, `npm run build`, and deploys `dist/` to GitHub Pages.
