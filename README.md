# Shiftly — منصة إدارة الورديات والحضور

منصة SaaS متعددة المستأجرين، عربية أولاً، تتكون من موقع ويب وتطبيق جوال (iOS و Android) ووضع كشك، فوق خادم واحد مقسّم إلى وحدات.

> الحالة: **المرحلة 1 (الأساس)** — انظر `docs/phase-1-status.md` لما تم وما تبقى، و`docs/decisions.md` للقرارات الأمنية وأسبابها.

## هيكل المستودع

```
apps/
  api/        خادم NestJS (REST + OpenAPI) — وفيه أيضاً العامل الخلفي src/worker.ts
  web/        موقع Next.js (RTL أصلي، وضع داكن)
  mobile/     تطبيق Expo لـ iOS و Android (ويشمل وضع الكشك لاحقاً)
packages/
  shared/     قواعد الأعمال المشتركة: الصلاحيات، التحقق، أمان Excel، ربط الأعمدة — بلا أي مكتبة خارجية
  i18n/       النصوص العربية والإنجليزية، التاريخ الهجري، الأرقام العربية، الريال
  api-client/ عميل API واحد للويب والجوال (تكافؤ المزايا)
db/
  migrations/ مخطط قاعدة البيانات + سياسات العزل RLS + سجل التدقيق
  tests/      اختبارات تثبت أن شركة لا ترى بيانات شركة أخرى
  seed/       بيانات وهمية للتطوير فقط
```

## التشغيل محلياً

المتطلبات: Node 22+، pnpm 10، Docker.

```bash
cp .env.example .env
# ضع مفتاحاً محلياً في DEV_KEK_BASE64:
openssl rand -base64 32

pnpm install
pnpm db:up            # PostgreSQL 16 + Redis + ClamAV
pnpm db:migrate       # يطبّق المخطط
pnpm db:seed          # شركتان وهميتان + موظف يعمل في الشركتين
pnpm --filter @shiftly/api dev:set-password owner.a@example.test   # كلمة مرور لمستخدم وهمي

pnpm --filter @shiftly/api dev            # الخادم على :4000 — مواصفات OpenAPI على /docs-json
pnpm --filter @shiftly/api start:worker   # العامل الخلفي (الاستيراد)
pnpm --filter @shiftly/web dev            # الموقع على :3000
pnpm --filter @shiftly/mobile start       # التطبيق (Expo)
```

## الاختبارات

```bash
pnpm test:unit   # 54 اختباراً: الصلاحيات، التحقق، Excel، التشفير، MFA، الرموز، الاستيراد، التعريب، العميل
pnpm db:test     # يبني قاعدة مؤقتة ويشغّل اختبارات العزل والتدقيق والتراجع واستعلامات الـ API بصلاحيات app_user
python3 apps/api/test/verify_encrypted_zip.py   # تحقق مستقل من ملف التصدير المحمي بكلمة مرور
bash apps/api/test/integration/run.sh   # 60 اختباراً بالمكتبات الحقيقية: تكامل، 19 هجوماً، Excel الحقيقي، حالات الاستيراد، الأداء
pnpm --filter @shiftly/web test:e2e      # Playwright في Chromium على الخادم والويب الحقيقيين (شغّل API وworker وnext start أولاً)
```

قاعدة إلزامية: أي جدول جديد فيه `tenant_id` بدون RLS مفعّل ومفروض يُفشل `pnpm db:test` تلقائياً.

## النشر

- **البيئات:** تطوير، اختبار (staging)، إنتاج — كل بيئة بقاعدة وأسرار منفصلة في Secret Manager.
- **الخادم والعامل:** صورتان من نفس الحزمة `apps/api` (`start` و `start:worker`) على Kubernetes في منطقة سعودية.
- **قاعدة البيانات:** `pnpm db:migrate` بحساب المُهاجِر فقط. التطبيق يتصل بـ `app_user` الذي لا يستطيع تجاوز RLS.
- **الجوال:** `eas build --profile preview` (TestFlight والاختبار الداخلي في Google Play)، و`eas build --profile production` للمتاجر، وتحديثات عاجلة عبر `eas update`.
- **GitHub Actions (كل دفعة):** `unit` (الأنواع لكل الحزم + اختبارات الوحدة) · `database` (العزل والتدقيق والتراجع) · `integration` (NestJS وpg وRedis وargon2 وExcelJS الحقيقية) · `e2e` (متصفح حقيقي → Next.js → API + worker → Postgres + Redis، مع فحص أن السجلات خالية من البيانات الشخصية) · `mobile` (حزمة Expo لأندرويد وiOS) · `security` (gitleaks وCodeQL وتدقيق الحزم وSemgrep). تقرير Playwright بالصور في Artifacts.
- **خط النشر:** `.github/workflows/ci.yml` — يمنع النشر عند فشل أي اختبار أو وجود سر في الكود أو ثغرة حرجة/عالية في المكتبات أو نتيجة SAST/DAST.

## قواعد العمل

- لا بيانات حقيقية في بيئة التطوير — البيانات الوهمية فقط.
- كل ميزة تُختبر على الويب والجوال، وباللغتين، وفي الوضع الداكن.
- لا يُعدَّل ملف migration بعد تطبيقه؛ أضف ملفاً جديداً (`migrate.sh` يرفض التعديل).
- الحقول الحساسة (الهوية، الآيبان، الراتب) لا تُكتب إلا مشفّرة، ولا تظهر في السجلات.
