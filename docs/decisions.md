# القرارات الأمنية والتقنية — المرحلة 1

كل قرار: ماذا قررنا، ولماذا، وما الذي يجعلنا نعيد النظر فيه.

## العزل بين الشركات
| القرار | السبب |
| --- | --- |
| قاعدة مشتركة + PostgreSQL RLS **مفعّل ومفروض (FORCE)** على كل جدول فيه `tenant_id` | العزل يُطبَّق في قاعدة البيانات نفسها، فخطأ في كود الـ API لا يكفي لتسريب بيانات |
| التطبيق يتصل بدور `app_user` بلا `BYPASSRLS` وليس مالكاً لأي جدول | المالك والمستخدم الخارق يتجاوزان RLS؛ الفصل يغلق هذا الباب |
| سياق الطلب يُضبط بـ `set_config(..., true)` داخل معاملة لكل طلب | القيمة تختفي عند نهاية المعاملة فلا تنتقل لطلب آخر على نفس الاتصال |
| مفاتيح أجنبية مركّبة `(tenant_id, id)` | تمنع ربط سجل بسجل من شركة أخرى حتى لو عُرف معرّفه |
| اختبار آلي يفشل إذا وُجد جدول فيه `tenant_id` بلا RLS | يحمي الجداول التي ستُضاف في المراحل القادمة |
| ردّ 404 (لا 403) على سجل خارج نطاق المستخدم | لا نؤكد وجود سجل لا يحق له رؤيته |

## المصادقة
| القرار | السبب |
| --- | --- |
| Argon2id بمعاملات OWASP (m=19MiB, t=2, p=1) | المعيار الموصى به حالياً لتخزين كلمات المرور |
| فحص كلمات المرور المسرّبة بأسلوب k-anonymity | لا يغادر الخادم إلا أول 5 أحرف من الهاش؛ عند تعطل الخدمة نسمح (fail-open) مع بقاء السياسة المحلية |
| طول 12 حرفاً كحد أدنى بلا قواعد تركيب، وقبول عبارات عربية | متوافق مع ASVS 2.1؛ القواعد المعقدة تدفع لكلمات أضعف |
| قفل تدريجي: 5 محاولات ثم دقيقة تتضاعف حتى ساعة | يبطئ التخمين دون قفل دائم يستغله مهاجم لتعطيل الحسابات |
| تحقق وهمي كامل عند عدم وجود الحساب | زمن الرد لا يكشف أي البريد مسجّل |
| MFA إلزامي لكل دور أعلى من موظف، بـ TOTP مكتوب داخلياً (RFC 6238، مختبر بمتجهات المعيار) | بلا مكتبة خارجية في مسار حساس؛ منع إعادة استخدام الرمز نفسه |
| رمز وصول Ed25519 لمدة 10 دقائق، والخوارزمية مثبّتة عند التحقق | يمنع هجمات `alg: none` وخلط الخوارزميات |
| رمز تحديث عشوائي 256 بت، يُخزَّن هاشه فقط، ويُدوَّر في كل استخدام | إعادة استخدام رمز قديم = سرقة → إلغاء كل جلسات العائلة |
| الويب: رمز التحديث في كوكي HttpOnly + SameSite=Strict، ورمز الوصول في الذاكرة فقط | هجوم XSS لا يستطيع قراءة رمز طويل الأمد |
| الجوال: Keychain/Keystore بخيار `WHEN_UNLOCKED_THIS_DEVICE_ONLY` | لا يُنسخ للنسخ الاحتياطي السحابي أو لجهاز آخر |
| الحارس يقرأ العضوية والدور من القاعدة في كل طلب | إيقاف موظف أو تغيير دوره يسري فوراً |
| الحارس يرفض الجلسة الملغاة في كل المسارات | تسجيل الخروج يسري فوراً، لا بعد انتهاء الرمز |
| إضافة جهاز مصادقة ثانٍ تتطلب جلسة MFA | كلمة مرور مسروقة لا تكفي لتسجيل جهاز المهاجم |

## التشفير
| القرار | السبب |
| --- | --- |
| تشفير مغلّف: مفتاح بيانات لكل شركة، يغلّفه مفتاح KMS | تدوير المفتاح الرئيسي لا يحتاج إعادة تشفير البيانات؛ تسرّب قاعدة البيانات وحده لا يكفي |
| AES-256-GCM مع ربط النص المشفّر بالشركة والعمود (AAD) | قيمة منسوخة لشركة أو عمود آخر تفشل في فك التشفير بدل أن تُقرأ |
| فهرس أعمى HMAC لرقم الهوية | بحث ومنع تكرار دون تخزين الرقم الصريح |
| مدير المفاتيح المحلي يرفض العمل في الإنتاج | لا يمكن نشر الإنتاج بمفتاح تطوير بالخطأ |

## سجل التدقيق
| القرار | السبب |
| --- | --- |
| يُكتب بمشغّلات (triggers) في قاعدة البيانات | لا يوجد مسار في الكود ينسى التسجيل |
| إضافة فقط: التعديل والحذف مرفوضان حتى للمالك | سجل لا يمكن العبث به |
| سلسلة هاش لكل شركة + دالة تحقق | أي تعديل مباشر على الملفات يُكتشف |
| إخفاء الحقول الحساسة قبل الكتابة في السجل | السجل نفسه لا يصبح مصدر تسريب |

## Excel
| القرار | السبب |
| --- | --- |
| فحص بنية الملف قبل أي قراءة (دليل ZIP فقط) | ملف خبيث أو قنبلة مضغوطة يُرفض دون فك ضغطه |
| تحديد النوع من محتوى الملف لا من الامتداد | ملف exe بامتداد csv يُرفض |
| رفض الماكرو حتى لو أُعيدت تسمية الملف إلى xlsx، ورفض الروابط والكائنات الخارجية | يمنع تشغيل كود عند فتح الملف |
| معالجة حقن الصيغ في الاتجاهين (استيراد وتصدير) | حماية من يفتح الملف لاحقاً |
| التصدير يمر بنفس فلتر الصلاحيات ويُسجَّل | لا يصدّر المستخدم أكثر مما يراه |
| كلمة مرور التصدير في جسم الطلب (POST) لا في الرابط | الروابط تُحفظ في سجلات الخوادم |
| الملف المحمي = ZIP مشفّر AES-256 (WinZip AE-2) | حماية الورقة في Excel ليست تشفيراً وتُزال بسهولة؛ تحقق منه مفكّك مستقل |
| حفظ كل الاستيراد في معاملة واحدة مع نقطة حفظ لكل صف | صف متعارض يُعاد للمعاينة كخطأ بدل إفشال الدفعة كلها |
| وضع «إنشاء جديد» لا يخترع رقماً وظيفياً | رقم موجود يُعاد للمستخدم ليقرر بدل تغيير صامت |

## قرارات تقنية
| القرار | السبب |
| --- | --- |
| العامل الخلفي نقطة دخول ثانية في `apps/api` لا تطبيق منفصل | يشارك نفس كود القاعدة والتشفير والتحقق؛ ويُنشر كحاوية مستقلة |
| حزمة `shared` بلا أي مكتبة خارجية | نفس القواعد تعمل في الخادم والمتصفح والجوال، وتُختبر دون بناء |
| SheetJS لملفات xls القديمة فقط، و ExcelJS للباقي | ExcelJS لا يقرأ xls |
| `zod` للتحقق من الطلبات في الـ API | كما في الخطة؛ والمنطق المشترك نفسه بلا مكتبات |

## قرارات من جولة الاختبار الثانية
| القرار | السبب |
| --- | --- |
| أعمدة `date` تُرجع نصاً `YYYY-MM-DD` | التاريخ لا منطقة زمنية له؛ تحويله لـ Date يزيحه يوماً حسب توقيت الخادم |
| أي وقت يُقارن لاحقاً يُنسخ داخل SQL لا عبر JavaScript | JavaScript يقطع الميكروثانية فتفشل المقارنة |
| عامل MFA أو حقل مشفّر تالف يُتخطّى ويُسجَّل | عطل في سجل واحد لا يعطّل الدخول أو القائمة للجميع |
| فك التشفير يتحقق من الطول قبل القراءة | رسالة خطأ واضحة بدل انهيار داخل كود Buffer |
| ترقيم صفحات الموظفين على الرقم الوظيفي | فريد لكل شركة، فالترتيب مفهوم للمستخدم والترقيم يبقى سريعاً |

## قرارات من اختبار الاختراق الداخلي
| القرار | السبب |
| --- | --- |
| فشل رمز MFA يُحتسب في قفل الحساب، والنجاح يُسجَّل بعد الرمز لا بعد كلمة المرور | منع تخمين الرمز عبر تسجيلات دخول متكررة |
| كل «استهلاك مرة واحدة» (رمز التحديث، خطوة TOTP، حفظ الاستيراد) يتم بتحديث ذرّي مشروط | الطلبات المتزامنة لا تتجاوز القاعدة |
| الصلاحيات تُفحص في كل قناة: النموذج والاستيراد والتصدير والتقارير | ملف Excel ليس طريقاً خلفياً |
| إنهاء الخدمة يعطّل العضوية | الوصول ينتهي مع التوظيف |
| `TRUST_PROXY_HOPS` صريح (1 خلف موازن الأحمال) | لا ثقة افتراضية بترويسات العميل |
| مهلة خمول 30 دقيقة لجلسات الويب | متطلب الأمان في التلقين؛ الجوال محمي بقفل الجهاز |

## مفتوح — يحتاج قرارك
- **رسالة «الحساب مقفل»** تكشف أن البريد مسجّل (الحساب غير الموجود لا يُقفل). البديل: رسالة موحّدة للجميع، لكنها تربك المستخدم الحقيقي المقفل. أبقيتها واضحة؛ القرار لك.
- **مزوّد KMS:** المحوّل المحلي جاهز؛ محوّل Google Cloud KMS أو AWS KMS يُضاف عند تثبيت المزوّد السحابي. الخادم يرفض العمل في الإنتاج بدونه.
- **الحذف بعد مدة الاحتفاظ (PDPL):** سجل التدقيق يُحذف كأقسام شهرية كاملة بإجراء مُدقَّق، بعد تحديد مدة الاحتفاظ القانونية معك.

## Supply chain: pnpm trustPolicy exceptions (2026-12-07, approved by owner — option 1)
- `trustPolicy: no-downgrade` rejects a version that has less provenance evidence than an earlier release.
- 34 packages were flagged. 32 are Expo SDK 57 packages, all published by `alanhughes`, a listed Expo maintainer, from github.com/expo/expo. The other two are `chokidar` (published by its author, paulmillr) and `undici-types` (published by matteo.collina, a Node.js maintainer).
- Each was checked in CI: who published it, whether that publisher is listed as a maintainer, and that the repo URL is the official one. The cause is that stable releases are published by hand, while canary releases come from CI with provenance, so the stable ones look like a downgrade. Nothing points to a package takeover.
- Exceptions are pinned to **exact versions**. Any upgrade gets checked again and needs a fresh review.
- Why not turn the policy off: the check still protects every other dependency, which is where most of the risk is.

## Logs: path only, never query strings (2026-12-07)
- Fastify's request serializer logs `method`, the path and the request id. Query strings carry search terms (names, phone numbers), which are personal data under PDPL.
- CI (`e2e` job) greps the real API and worker logs after the browser run and fails on a searched name, a test e-mail or a password.

## OpenAPI without Swagger UI (2026-12-07)
- Non-production only: the API serves the JSON spec at `/docs-json`. Swagger UI on Fastify needs `@fastify/static`, which would add a static-file server to the API, and the version that fits had a high-severity advisory. Import the JSON into Swagger UI or Postman locally.

## Hosting: on-premises on one machine (owner's decision, 2026-12-07) — short trial on Windows 10
- Package: `deploy/onprem` (Docker Compose). Caddy is the only service with published ports (80/443, automatic Let's Encrypt). Postgres, Redis, Vault and ClamAV sit on an `internal: true` Docker network.
- Keys: **HashiCorp Vault, Transit engine** (assumed, since the owner did not answer the key-storage question). Per-tenant data keys are wrapped by a key that never leaves Vault. The app's AppRole can only encrypt and decrypt; reading, exporting, deleting and rotating the key are refused, and this is tested against a real Vault in CI. Shamir split: 3 unseal keys, threshold 2, held offline by the owner. Vault starts sealed after a reboot, by design.
- Files: local volume (`STORAGE_DIR`) instead of S3. Backups: nightly `pg_dump` + files + Vault storage, encrypted with GPG AES-256 into `BACKUP_DIR` (assumed: a second disk or NAS), kept 14 days. CI restores a backup into a scratch database on every push.
- Windows 10 is the owner's choice for a short trial. Risks were raised: end of support (needs ESU), BitLocker, and that real employee data makes it production under PDPL. Docker Engine inside WSL2 is the default because it is free; Docker Desktop's free tier depends on company size and revenue.
- Why not a cloud KMS / object storage: the hosting decision is on-premises. The GCP/AWS adapters remain stubs that refuse to start.
