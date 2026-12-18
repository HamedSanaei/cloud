import { Clock3, Mail, MapPin, MessageSquare, Phone, ShieldAlert } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { BRAND_NAME, BrandMark } from '../components/Brand'
import { BUSINESS_CONTACT, PUBLIC_LEGAL_LINKS } from './contact'
import { FooterContactDetails } from './FooterContactDetails'

interface LegalSection {
  heading: string
  paragraphs: readonly string[]
  bullets?: readonly string[]
  emphasis?: 'abuse'
}

interface LegalDocument {
  path: '/terms' | '/privacy' | '/contact'
  title: string
  lead: string
  sections: readonly LegalSection[]
}

const legalDocuments: Record<LegalDocument['path'], LegalDocument> = {
  '/terms': {
    path: '/terms',
    title: 'قوانین و مقررات',
    lead: 'هدف ما در پارس سرور ارائهٔ خدمات سرور ابری و مجازی (VPS) به‌صورت شفاف، منصفانه و پایدار است. پیش از ثبت‌نام یا ثبت سفارش، مطالعهٔ این شرایط و ضوابط به شما کمک می‌کند با نحوهٔ محاسبهٔ هزینه، تحویل، لغو سرویس و سیاست استفادهٔ مجاز آشنا شوید.',
    sections: [
      {
        heading: '۱. کلیات و مشخصات ارائه‌دهنده (ماده ۳۳ قانون تجارت الکترونیکی)',
        paragraphs: [
          'پارس سرور به نشانی اینترنتی parserver.ir ارائه‌دهندهٔ خدمات میزبانی و مدیریت سرورهای ابری و مجازی (VPS) با پرداخت ریالی و پنل فارسی است. پیش از تأیید هر سفارش، مشخصات کامل فنی (موقعیت دیتاسنتر، پردازنده، حافظه، دیسک، ترافیک مشمول، دورهٔ پرداخت و مبلغ نهایی) در پیش‌فاکتور پنل در اختیار کاربر قرار می‌گیرد.',
          'ثبت‌نام در سایت، ورود به حساب یا تأیید نهایی سفارش به‌معنای مطالعه و پذیرش این قوانین و مقررات و همچنین سند حریم خصوصی است. راه‌های ارتباطی رسمی و پشتیبانی شبانه‌روزی پارس سرور در پایین همین صفحه و در صفحهٔ «تماس با ما» بدون نیاز به ورود به حساب در دسترس است.',
        ],
      },
      {
        heading: '۲. حساب کاربری و امنیت دسترسی',
        paragraphs: [
          'برای سفارش و مدیریت سرورها، ایجاد حساب کاربری با شمارهٔ همراه یا نشانی ایمیل واقعی و متعلق به خود کاربر ضروری است تا اطلاع‌رسانی‌های مالی، فنی و امنیتی به موقع به دست شما برسد.',
          'حفظ امنیت رمز عبور، کدهای تأیید یک‌بارمصرف و اطلاعات ورود به سرور (از جمله کلید SSH و رمز root) بر عهدهٔ کاربر است. در صورت مشاهدهٔ هرگونه ورود یا فعالیت مشکوک، می‌توانید نشست‌های فعال را از پنل ببندید و در هر ساعت از شبانه‌روز با پشتیبانی تماس بگیرید.',
        ],
      },
      {
        heading: '۳. خرید، نحوهٔ محاسبه و پرداخت سرورهای ساعتی و ماهانه',
        paragraphs: [
          'مبلغ نهایی هر سفارش پیش از پرداخت در پیش‌فاکتور پنل نمایش داده می‌شود و تسویه از طریق موجودی کیف پول ریالی (قابل شارژ از طریق درگاه بانکی مجاز) انجام می‌گیرد.',
        ],
        bullets: [
          'سرویس ساعتی: هزینهٔ هر ساعت جدید بر اساس نرخ معتبر ارز و قواعد قیمت‌گذاری همان زمان محاسبه و از کیف پول کسر می‌شود. توجه داشته باشید که خاموش‌کردن (Power Off) سرور به‌تنهایی منابع اختصاص‌یافته را آزاد نمی‌کند و محاسبهٔ هزینه تا زمان حذف کامل سرور از پنل ادامه دارد. در صورت ناکافی‌بودن موجودی کیف پول، پس از ارسال هشدار، سرویس ساعتی ممکن است معلق یا متوقف شود.',
          'سرویس ماهانه: مبلغ پیش‌فاکتور پذیرفته‌شده برای کل دورهٔ ماهانهٔ پرداخت‌شده ثابت می‌ماند و تغییر نرخ ارز در میانهٔ همان ماه هزینهٔ اضافه‌ای ایجاد نمی‌کند. تمدید دورهٔ بعدی بر اساس تعرفهٔ معتبر زمان تمدید محاسبه می‌شود.',
          'ترافیک شبکه و گزینه‌های اضافی: سهمیهٔ ترافیک مشمول هر پلن و هزینهٔ گزینه‌هایی مانند آی‌پی IPv4 اختصاصی پیش از خرید به‌روشنی نمایش داده می‌شود و مصرف بیش از سهمیه طبق تعرفهٔ اعلام‌شده محاسبه خواهد شد.',
        ],
      },
      {
        heading: '۴. زمان و نحوهٔ تحویل سرویس',
        paragraphs: [
          'بلافاصله پس از تأیید سفارش و کسر مبلغ از کیف پول، فرایند ساخت و راه‌اندازی سرور به‌صورت خودکار آغاز می‌شود و معمولاً ظرف چند دقیقه اطلاعات اتصال و مدیریت آن در بخش «سرورهای من» در پنل کاربری در دسترس قرار می‌گیرد.',
          'اگر به‌دلیل محدودیت لحظه‌ای ظرفیت دیتاسنتر یا خطای فنی ارائه‌دهنده، ساخت سرور با موفقیت انجام نشود، سفارش لغو شده و کل مبلغ کسرشده به‌طور کامل و خودکار به کیف پول کاربر بازمی‌گردد.',
        ],
      },
      {
        heading: '۵. لغو سرویس، بازگشت وجه و اعمال حق انصراف (ماده ۳۷ قانون تجارت الکترونیکی)',
        paragraphs: [
          'پارس سرور به حقوق مصرف‌کننده در قانون تجارت الکترونیکی، از جمله ماده ۳۷، پایبند است. از آنجا که سرورهای ابری و مجازی جزو خدمات دیجیتال با تخصیص آنی و اختصاصی منابع دیتاسنتری هستند و ارائهٔ آن‌ها با درخواست کاربر بلافاصله پس از تأیید سفارش آغاز می‌شود، لغو سرویس و بازگشت وجه به شکل شفاف و منصفانهٔ زیر انجام می‌گیرد:',
        ],
        bullets: [
          'عدم تحویل یا مغایرت فنی: اگر سرویس تحویل داده نشود یا مشخصات فنی تحویل‌شده با پیش‌فاکتور تأییدشده مغایرت قابل اثبات داشته باشد، کاربر حق انصراف کامل دارد و تمام وجه به کیف پول یا (به‌درخواست کاربر و مطابق ضوابط بانکی) به همان حساب بانکی مبدأ بازگردانده می‌شود.',
          'لغو سرویس ساعتی: کاربر در هر لحظه و بدون جریمه می‌تواند سرور ساعتی را از پنل حذف کند تا محاسبهٔ هزینه برای ساعات بعدی بلافاصله متوقف شود؛ هزینهٔ صرفاً ساعات واقعی استفاده‌شده کسر شده و ماندهٔ موجودی کیف پول حفظ می‌شود.',
          'سرویس ماهانه و عودت موجودی کیف پول: درخواست لغو دورهٔ ماهانه یا عودت ماندهٔ مصرف‌نشدهٔ کیف پول از طریق تیکت پشتیبانی با انعطاف بررسی می‌شود و مبلغ قابل استرداد (پس از کسر هزینهٔ منابع مصرف‌شده و در صورت وجود، کارمزدهای قطعی بانکی) حداکثر ظرف ۷ روز کاری به شماره شبا یا کارت متعلق به همان صاحب حساب واریز می‌گردد.',
          'استثنای تخلف و سوءاستفاده: سرویس‌ها و حساب‌هایی که به‌دلیل نقض سیاست استفادهٔ مجاز و گزارش Abuse مسدود شوند، مشمول بازگشت وجه برای سرویس متخلف نخواهند بود.',
        ],
      },
      {
        heading: '۶. سیاست استفادهٔ مجاز و منع سوءاستفاده (Abuse Policy)',
        emphasis: 'abuse',
        paragraphs: [
          'برای حفظ کیفیت، اعتبار آی‌پی‌ها و پایداری شبکه برای همهٔ مشتریان، استفاده از سرورهای پارس سرور تابع استانداردهای سخت‌گیرانهٔ دیتاسنترهای همکار (از جمله قوانین منع سوءاستفادهٔ دیتاسنتر هتزنر) و قوانین جاری کشور است. فعالیت‌های زیر روی سرورها اکیداً ممنوع است:',
        ],
        bullets: [
          'هرگونه پورت‌اسکن (Port Scanning)، اسکن شبکه (Network Scanning)، جستجوی آسیب‌پذیری روی سرورها یا شبکه‌های دیگر و انجام تست نفوذ بدون مجوز کتبی معتبر.',
          'انجام یا مشارکت در حملات DDoS و DoS، ارسال بسته‌های مخرب (Flood)، حملات حدس رمز (Brute-Force)، میزبانی بات‌نت (Botnet)، بدافزار و فیشینگ (Phishing).',
          'ارسال ایمیل‌های ناخواسته و انبوه (Spam)، سوءاستفاده از رلهٔ ایمیل، جعل هویت و فعالیت‌های کلاهبردارانه.',
          'نقض حقوق مالکیت فکری و کپی‌رایت (از جمله اشتراک‌گذاری غیرمجاز فایل و تورنتِ دارای گزارش DMCA)، استخراج غیرمجاز رمزارز (Cryptojacking) یا هر رفتاری که منجر به ثبت گزارش Abuse از سوی دیتاسنتر شود.',
          'مسدودسازی دائم حساب در صورت تخلف: در صورت انجام پورت‌اسکن، حملات شبکه‌ای، فیشینگ، اسپم یا دریافت گزارش معتبر Abuse از دیتاسنتر، پارس سرور مجاز است سرویس متخلف را بلافاصله بدون اطلاع قبلی متوقف کرده و حساب کاربری مربوطه را به‌صورت دائم مسدود (بن دائم) نماید.',
        ],
      },
      {
        heading: '۷. پشتیبان‌گیری، پشتیبانی شبانه‌روزی و به‌روزرسانی قوانین',
        paragraphs: [
          'تیم پشتیبانی پارس سرور به‌صورت شبانه‌روزی (۲۴ ساعته در ۷ روز هفته) از طریق تیکت پنل، ایمیل info@parserver.ir و تلفن پشتیبانی 021-28427477 آمادهٔ پاسخگویی و کمک به کاربران است.',
          'پارس سرور تمام تلاش خود را برای پایداری و در دسترس بودن زیرساخت انجام می‌دهد، اما مسئولیت تهیه و نگهداری نسخهٔ پشتیبان (Backup) منظم از فایل‌ها، پایگاه داده و تنظیمات داخل سرور بر عهدهٔ کاربر است و توصیه می‌شود از داده‌های مهم خود نسخهٔ پشتیبان خارج از سرور نیز نگهداری کنید.',
          'در صورت نیاز به اصلاح یا تکمیل این قوانین، نسخهٔ به‌روز در همین نشانی منتشر می‌شود و ادامهٔ استفاده یا ثبت سفارش جدید به‌معنای پذیرش نسخهٔ تازه خواهد بود.',
        ],
      },
    ],
  },
  '/privacy': {
    path: '/privacy',
    title: 'حریم خصوصی',
    lead: 'در پارس سرور به حریم خصوصی و امنیت داده‌های شما احترام می‌گذاریم. در این صفحه به‌روشنی توضیح داده‌ایم چه اطلاعاتی برای ارائهٔ خدمات ثبت می‌شود و چگونه از آن‌ها محافظت می‌کنیم.',
    sections: [
      {
        heading: 'حساب کاربری و ورود',
        paragraphs: [
          'اطلاعاتی مانند نام، شمارهٔ همراه یا نشانی ایمیل صرفاً برای ساخت حساب، ارسال کد تأیید، بازیابی دسترسی و اطلاع‌رسانی‌های ضروری سرویس استفاده می‌شود. اگر ورود با گوگل را انتخاب کنید، تنها اطلاعات پایهٔ لازم برای شناسایی حساب از گوگل دریافت می‌شود و کوکی نشست برای حفظ ورود امن شما به پنل به کار می‌رود.',
        ],
      },
      {
        heading: 'سفارش، پرداخت و پشتیبانی',
        paragraphs: [
          'اطلاعات سفارش‌ها، تراکنش‌های کیف پول و وضعیت پرداخت‌ها برای ارائهٔ سرویس و نمایش سوابق مالی در پنل ثبت می‌شود. پرداخت آنلاین مستقیماً در صفحهٔ درگاه بانکی مجاز انجام می‌گیرد و پارس سرور اطلاعات محرمانهٔ کارت بانکی شما را ذخیره نمی‌کند. محتوای تیکت‌ها صرفاً برای رسیدگی به درخواست شما در اختیار تیم پشتیبانی قرار می‌گیرد.',
        ],
      },
      {
        heading: 'ارتباط با ارائه‌دهندگان زیرساخت و پیام‌رسانی',
        paragraphs: [
          'برای ارسال کد ورود یا پیامک/ایمیل خدماتی، شمارهٔ همراه یا نشانی ایمیل به سرویس‌دهندهٔ ارسال همان پیام تحویل داده می‌شود. هنگام سفارش سرور ابری، تنها مشخصات فنی لازم برای ساخت و مدیریت سرویس به دیتاسنتر انتخاب‌شده ارسال می‌گردد و اطلاعات شخصی کاربران به اشخاص ثالث فروخته یا واگذار نمی‌شود.',
        ],
      },
    ],
  },
  '/contact': {
    path: '/contact',
    title: 'تماس با ما',
    lead: 'تیم پشتیبانی پارس سرور به‌صورت شبانه‌روزی (۲۴ ساعته در ۷ روز هفته) آمادهٔ پاسخگویی به پرسش‌های پیش از خرید، پیگیری سفارش‌ها و راهنمایی فنی شماست.',
    sections: [
      {
        heading: 'راه‌های ارتباط مستقیم',
        paragraphs: [
          'در هر ساعت از شبانه‌روز می‌توانید از طریق تلفن پشتیبانی یا ایمیل رسمی زیر با ما در ارتباط باشید. اگر در پارس سرور حساب کاربری دارید، ثبت تیکت در پنل سریع‌ترین راه برای پیگیری دقیق وضعیت سرورها و تراکنش‌هاست.',
        ],
      },
    ],
  },
}

export type LegalDocumentEntry = LegalDocument

export function getLegalDocument(path: string): LegalDocumentEntry | undefined {
  return path === '/terms' || path === '/privacy' || path === '/contact' ? legalDocuments[path] : undefined
}

function ContactDetailsCard() {
  return (
    <section className="legal-contact-card" aria-label="اطلاعات تماس رسمی پارس سرور">
      <h2>اطلاعات تماس و پشتیبانی</h2>
      <dl className="legal-contact-grid">
        <div>
          <dt><Phone size={16} aria-hidden="true" /> تلفن پشتیبانی</dt>
          <dd><a href={BUSINESS_CONTACT.phoneHref}><bdi dir="ltr">{BUSINESS_CONTACT.phoneDisplay}</bdi></a></dd>
        </div>
        <div>
          <dt><Clock3 size={16} aria-hidden="true" /> ساعات پاسخگویی</dt>
          <dd>{BUSINESS_CONTACT.supportHours}</dd>
        </div>
        <div>
          <dt><Mail size={16} aria-hidden="true" /> ایمیل رسمی</dt>
          <dd><a href={BUSINESS_CONTACT.emailHref}><bdi dir="ltr">{BUSINESS_CONTACT.email}</bdi></a></dd>
        </div>
        <div>
          <dt><MessageSquare size={16} aria-hidden="true" /> پشتیبانی پنل کاربری</dt>
          <dd><Link to="/tickets">ثبت و پیگیری تیکت پشتیبانی</Link></dd>
        </div>
        {BUSINESS_CONTACT.address && (
          <div className="legal-contact-grid__wide">
            <dt><MapPin size={16} aria-hidden="true" /> نشانی پستی</dt>
            <dd>{BUSINESS_CONTACT.address}</dd>
          </div>
        )}
        {BUSINESS_CONTACT.postalCode && (
          <div>
            <dt>کد پستی</dt>
            <dd><bdi dir="ltr">{BUSINESS_CONTACT.postalCode}</bdi></dd>
          </div>
        )}
      </dl>
    </section>
  )
}

export function LegalPage({ entry }: { entry: LegalDocumentEntry }) {
  const { user } = useAuth()
  return (
    <div className="landing-page legal-page" dir="rtl">
      <header className="landing-header">
        <nav className="landing-nav legal-nav" aria-label="ناوبری صفحات عمومی">
          <Link className="public-logo" to="/"><BrandMark /><strong>{BRAND_NAME}</strong></Link>
          <div className="hetzner-nav">
            <Link to="/">صفحهٔ اصلی</Link>
            <Link to="/hetzner">سرور هتزنر</Link>
            {PUBLIC_LEGAL_LINKS.map((item) => (
              <Link key={item.to} to={item.to} aria-current={entry.path === item.to ? 'page' : undefined}>{item.label}</Link>
            ))}
          </div>
          <Link className="button primary" to={user ? '/dashboard' : '/login'}>{user ? 'پنل مدیریت' : 'ورود به حساب'}</Link>
        </nav>
      </header>

      <main className="public-container legal-document">
        <nav className="public-breadcrumb" aria-label="مسیر صفحه">
          <Link to="/">پارس سرور</Link>
          <span aria-hidden="true"> / </span>
          <span aria-current="page">{entry.title}</span>
        </nav>
        <header className="legal-document__header">
          <h1>{entry.title}</h1>
          <p className="legal-document__lead">{entry.lead}</p>
        </header>

        {entry.path === '/contact' && <ContactDetailsCard />}

        {entry.sections.map((section) => (
          <section
            key={section.heading}
            className={section.emphasis === 'abuse' ? 'legal-section legal-section--abuse' : 'legal-section'}
          >
            <h2>
              {section.emphasis === 'abuse' && <ShieldAlert size={19} aria-hidden="true" />}
              <span>{section.heading}</span>
            </h2>
            {section.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
            {section.bullets && (
              <ul className="legal-list">
                {section.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
              </ul>
            )}
          </section>
        ))}

        {entry.path !== '/contact' && <ContactDetailsCard />}

        <p className="legal-document__footer-note">
          برای پرسش یا پیگیری درخواست خود، می‌توانید با تلفن پشتیبانی{' '}
          <a href={BUSINESS_CONTACT.phoneHref}><bdi dir="ltr">{BUSINESS_CONTACT.phoneDisplay}</bdi></a> تماس بگیرید، به{' '}
          <a href={BUSINESS_CONTACT.emailHref}><bdi dir="ltr">{BUSINESS_CONTACT.email}</bdi></a> ایمیل بفرستید یا{' '}
          <Link to="/tickets">پس از ورود به حساب، تیکت پشتیبانی ثبت کنید</Link>.
        </p>
      </main>

      <footer className="landing-footer">
        <div className="public-container">
          <div className="landing-footer-brand">
            <Link className="public-logo inverse" to="/"><BrandMark /><strong>{BRAND_NAME}</strong></Link>
            <p>پنل فارسی مدیریت زیرساخت و میزبانی ابری.</p>
            <FooterContactDetails />
          </div>
          <nav aria-label={`خدمات ${BRAND_NAME}`}>
            <Link to="/">صفحهٔ اصلی</Link>
            <Link to="/hetzner">سرور هتزنر</Link>
            {PUBLIC_LEGAL_LINKS.map((item) => <Link key={item.to} to={item.to}>{item.label}</Link>)}
          </nav>
          <small>© {BRAND_NAME} — تمامی حقوق محفوظ است.</small>
        </div>
      </footer>
    </div>
  )
}
