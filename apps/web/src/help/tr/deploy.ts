import type { HelpTopic } from '../types.js';

/** The dollar sign is written as an escape, so the literal reference is not taken for a template. */
const REF_VAULT = '\u0024{{vault:path#field}}';

export const DEPLOY_TOPICS_TR: Record<string, HelpTopic> = {
  dashboard: {
    title: 'Panel',
    summary:
      'Panelin açılış sayfası: servislerinizin durumu, son dağıtımlar ve operatörler için sunucunun yükü. "Her şey yolunda mı?" sorusunun en hızlı yanıtı buradadır.',
    sections: [
      {
        heading: 'Burada ne görürsünüz?',
        bullets: [
          'Resim, sunucunuzu bir konteyner sahası olarak gösterir. Her konteyner bir servis, her tank bir veritabanıdır: yeşil çalışıyor, kırmızı ilgi bekliyor, vinçteki konteyner dağıtılıyor, mavi uykuda, gri durduruldu. Yığın yükseldikçe kullanılan bellek artar. Küçük ışıklar kapıdan alan adı olan servislere, servislerden de veritabanlarına gider. Bağlantıyı gösterirler, canlı trafiği değil. Açmak için ada tıklayın.',
          'Üstteki kutu dağıtım başlatır: depo adresini, imajı ya da bir uygulamanın adını yazın.',
          'Klasik yerleşimde resmin yerinde kutular vardır. Servis sağlığı — her servis için bir kutu: sağlıklı, sağlıksız, uykuda, düğümde (başka bir sunucuda çalışır, panel onu yoklamaz) ya da boşta, dağıtılıyor, durduruldu, hata gibi bir durum.',
          'Panel sunucusunun CPU, bellek ve disk kullanımı (yalnızca operatörler görür).',
          'Yalnızca Klasik yerleşimde, Son etkinlik — en son dağıtımlar, durumları ve zamanları. Servisi açmak için adına tıklayın.',
          'Yalnızca Klasik yerleşimde, kısayollar: Yeni servis dağıt, Yönetilen veritabanları, Canlı telemetri ve operatörler için Küme düğümleri.',
        ],
      },
      {
        heading: 'Genelde sonra ne yapılır?',
        steps: [
          'Önce kırmızı olana bakın: servisi açıp Dağıtımlar sekmesini inceleyin.',
          'Bir servise, veritabanına ya da çoğu sayfaya adıyla gitmek için ⌘K / Ctrl+K tuşlarını kullanın.',
          'Operatörseniz "Başlarken" kartındaki adımları tamamlayın. Kartı gizleyebilirsiniz; bu sayfadaki bir bağlantı onu geri getirir.',
        ],
      },
      {
        heading: 'Canlı olaylar',
        body: [
          'Bu sayfadaki sayılar birkaç saniyede bir yenilenir. Denetim olaylarını (dağıtım, silme, giriş) anında görmek için sağ üstteki nabız simgesine basın; Olaylar bölmesi açılır. Operatörler bütün olayları, diğerleri yalnızca kendi yaptıklarını görür.',
        ],
        tip: 'Bellek sürekli yüksek mi? Servise CPU/bellek sınırı koyun (Servis → Ayarlar) ve geçmişe İzleme sayfasından bakın.',
      },
    ],
    related: [
      { label: 'Servis listesi', helpId: 'services' },
      { label: 'İzleme ve metrikler', helpId: 'monitoring' },
      { label: 'Denetim kaydı (Etkinlik)', helpId: 'activity' },
    ],
  },

  new: {
    title: 'Yeni kaynak',
    summary:
      'Her şeyi başlattığınız tek yer: uygulama dağıtın, yönetilen bir veritabanı başlatın ya da hazır bir uygulama kurun. Elinizdekini kutuya yapıştırın; panel onu okur ve yalnızca bilemediğini sorar.',
    sections: [
      {
        heading: 'Kutuyla dağıtmak',
        steps: [
          'Depo adresini (github.com/siz/uygulama), imaj adını (nginx:1.27) ya da Compose dosyasının tamamını yapıştırın. README dosyasından kopyalanan docker pull ya da git clone komutu da olur.',
          'Adı ve portu kontrol edin: port, uygulamanızın dinlediği port olmalıdır. Depo sizin için okunur; örnek .env dosyasında adı geçen değerler doldurmanız için sıralanır.',
          'Dağıt düğmesine basın. Aynı sayfa her adımı gösterir; sonunda uygulamanızı açan düğme ya da durma nedeni çıkar. Sayfadan ayrılabilirsiniz, dağıtım devam eder.',
          'Başarısız olursa "Değiştirip yeniden dene" yanıtlarınızı geri getirir ve aynı servisi düzeltir.',
        ],
        tip: 'Sunucu, sınır, birim ya da başka bir derleme paketi mi gerekiyor? "Bütün ayarları göster", yazdıklarınızla birlikte sihirbazın tamamını açar. Klasik yerleşimde yalnızca kartlar ve sihirbaz vardır.',
      },
      {
        heading: 'Hangisi bana göre?',
        bullets: [
          'Kodunuz bir Git deposunda — Git deposu. Herkese açık depo için başka bir şey gerekmez. Özel depo için Kaynaklar sayfasında kayıtlı bir token ya da dağıtım anahtarı gerekir; bunu bir servise yalnızca operatör bağlayabilir.',
          'Elinizde hazır bir imaj var — Docker imajı. Docker Hub, GHCR ya da özel bir kayıt deposundan olabilir.',
          'Deponuzda Dockerfile var — Dockerfile.',
          'Git deponuz yok — Kaynak yükle. Proje klasörünü .zip ya da .tar.gz olarak yükleyin.',
          'Derlemeden sonra yalnızca HTML, CSS ve JavaScript kalıyor — Statik site.',
          'Bir docker-compose.yml dosyanız var — Docker Compose (yalnızca operatörler).',
          'WordPress, n8n ya da benzeri hazır bir uygulama istiyorsunuz — Tek tıkla uygulamalar; kataloğun tamamı için Hub.',
          'Veritabanı gerekiyor — Veritabanları kartları; her motor için bir kart vardır.',
          'Operatörler ayrıca GitHub App (her push ile dağıtılan özel depolar) ve PM2 süreci (konteynersiz, doğrudan sunucuda çalışan Node.js uygulaması) kartlarını görür.',
        ],
      },
      {
        heading: 'Kart ve sihirbazla',
        steps: [
          'Listeyi daraltmak için kutuya bir ad yazın. Klasik yerleşimde / tuşu sizi kutuya götürür.',
          'Bir kart seçin ve sihirbazı doldurun. Varsayılanlar çoğu uygulamaya uyar; ancak port, uygulamanızın dinlediği port olmalıdır.',
          'Dağıt (Klasik düzende Hızlı dağıt da olur) düğmesine basın ve derleme logunu servisin Dağıtımlar sekmesinden izleyin.',
          'Servis çalışınca Alan adları sekmesinden bir alan adı ekleyin.',
        ],
        tip: 'Başka bir panelden mi geliyorsunuz? "Taşıma planını incele", NineDeploy CLI ile kaydedilen JSON planını açar ve neleri getireceğini gösterir. Bir operatör "Kaynakları hazırla" düğmesine basıp onaylayana kadar hiçbir şey oluşturulmaz.',
      },
    ],
    related: [
      { label: 'Tek tıkla şablonlar (Hub)', helpId: 'hub' },
      { label: 'Yönetilen veritabanları', helpId: 'databases' },
      { label: "Git kaynakları ve webhook'lar", helpId: 'sources' },
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
    ],
  },

  deploys: {
    title: 'Kuyruk',
    summary:
      'Görebildiğiniz bütün servislerde şu anda çalışan ya da sırada bekleyen dağıtımlar. Sayfa kendini yeniler. Biten dağıtımlar buradan çıkar, servisin geçmişinde kalır.',
    sections: [
      {
        heading: 'Durumlar ne demek?',
        bullets: [
          'Kuyrukta — sırasını bekliyor. Bir servisin dağıtımları birbiri ardına çalışır; yani "kuyruk #2 / 3" o servisin kendi sırasıdır. Dağıtım dondurma da dağıtımları burada bekletir.',
          'Derleniyor — imaj derleniyor ya da indiriliyor, ardından yeni sürüm açılıp sağlık kontrolünden geçiyor. Kontrol geçilene kadar ziyaretçiler eski sürümü görür.',
          'Dağıtılıyor — yeni sürüm kontrolü geçti, trafik ona aktarılıyor.',
          'CI bekleniyor — servis önce commit kontrollerinin başarıyla bitmesini bekliyor.',
        ],
      },
      {
        heading: 'Dağıtımı onaylamak',
        body: [
          'Onay gerektiren bir dağıtım hattına giden dağıtımlar en üstte "Onay bekliyor" olarak görünür. Bir çalışma alanı admini (yöneticisi) orada onaylar ya da reddeder; diğerleri kararı bir çalışma alanı yöneticisinin vereceğini görür.',
        ],
      },
      {
        heading: 'Dağıtımı durdurmak',
        steps: [
          'Satırındaki İptal düğmesine basın. Derleme ya da sağlık kontrolü hemen durur; trafiği aktarmaya başlamış bir dağıtım ise sonraki adımda durur.',
          'Zaten çalışan sürüm hizmet vermeyi sürdürür. PM2 süreci bunun dışındadır: yenisi başlamadan önce eskisi durur.',
          'O ana kadar yapılanların logunu görmek için servisi açın.',
        ],
        tip: 'Hiçbir şey ilerlemiyor mu? 6 saat geçtiği halde bitmeyen bir dağıtım Doktor sayfasında görünür; operatörler onu oradan iptal edebilir.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Doktor', helpId: 'doctor' },
      { label: 'Ayarlar · Dağıtım dondurma', helpId: 'settings.deploy-freeze' },
    ],
  },

  hub: {
    title: 'Hub — Tek tıkla şablonlar',
    summary:
      'Şablon galerisi: NineDeploy\'un tek onayla kurabildiği, seçilmiş popüler açık kaynak uygulamalar. İmaj, port, ortam değişkenleri ve veritabanı bağlantısı önceden hazırlanmıştır.',
    sections: [
      {
        heading: 'Şablon dağıtmak',
        steps: [
          'Galeride arayın ya da süzün, ardından nelerin çalışacağını görmek için bir şablon kartını açın.',
          '"Yapılandır ve dağıt" düğmesine basın; önerilen servis adını ve ayarları gözden geçirin.',
          'Dağıtımı başlatın. NineDeploy imajı indirir, servisi oluşturur ve diğer sürümler gibi çalıştırır.',
          "Alan adı bağlamak ya da ortam değişkenlerini değiştirmek için yeni servisi açın. Otomatik URL'ler açıksa (Ayarlar → Güvenlik) servis kendiliğinden bir adres alır.",
        ],
        bullets: [
          '"doğrulanmış" şablonlar NineDeploy\'un başlatma testinden geçmiştir; "topluluk" şablonları geçmemiştir, önce imajlarına ve ayarlarına bakın.',
          'Docker soketini kullanan ya da bir Compose yığını kuran şablonu yalnızca operatör dağıtabilir.',
          'Eklenti Pazarı sekmesi farklıdır: operatörler oradan panelin kendisine eklenti kurar.',
        ],
      },
      {
        heading: 'Veritabanı isteyen şablonlar',
        body: [
          'Veritabanı isteyen şablon bunu belirtir. Dağıttığınızda NineDeploy yalnızca onun için yönetilen bir veritabanı oluşturur (Postgres, MySQL, Redis, Mongo, …), hazır olmasını bekler ve bağlantı bilgilerini servise ortam değişkeni olarak verir. Bu veritabanını sonradan Veritabanları sayfasında bulursunuz.',
        ],
      },
      {
        heading: 'Özel şablon kaynakları',
        body: [
          'Yerleşik şablon kataloğu panelle birlikte gelir. Operatörler başka bir katalog gösterebilir (Ayarlar → Güvenlik → Şablon kayıt kaynağı). Uzaktaki katalog 6 saatte bir yeniden okunur.',
        ],
        tip: 'Şablonun oluşturduğu her şey sıradan bir servistir. Ortam değişkenlerini, alan adlarını, birimlerini ve derleme ayarlarını sonradan istediğiniz gibi değiştirebilirsiniz.',
      },
    ],
    related: [
      { label: 'Servis listesi', helpId: 'services' },
      { label: 'Yönetilen veritabanları', helpId: 'databases' },
      { label: 'Manifest Oluşturucu', helpId: 'manifest-creator' },
    ],
  },

  'manifest-creator': {
    title: 'Manifest Oluşturucu',
    summary:
      '.ninedeploy manifesti için adım adım bir düzenleyici. Manifest, bir deponun nasıl derleneceğini, çalıştırılacağını, dışarı açılacağını ve ne kadar kaynak kullanacağını anlatan dosyadır. Doğru bir manifesti burada hazırlayıp deponun kök klasörüne commit edin; o depoyu kullanan bütün servisler aynı ayarlarla başlar.',
    sections: [
      {
        heading: 'Nasıl kullanılır?',
        steps: [
          'Hazır ayarlardan biriyle (Node, Next.js, FastAPI, Django, Go, Rust, Rails, Laravel, Java, monorepo, arka plan işçisi, API + veritabanı) ya da boş başlayın.',
          'Yalnızca uygulamanın gerektirdiği bölümleri açın. Kapalı satır içinde ne ayarlandığını söyler, yanındaki dosya da siz yazdıkça değişir. Klasik düzende bölümler kenar çubuğunda, dosya Önizleme düğmesinin arkasındadır.',
          'Zaten bir .ninedeploy dosyanız mı var? ⋯ menüsünden açın (Klasik düzende İçe aktar). Dosya, dağıtımda kullanılan şemayla doğrulanır ve forma yüklenir.',
          'Her değişikliği oklarla geri alabilirsiniz. Taslak, sayfayı yenileseniz de kaybolmaz.',
          'Commit etmeden önce hataları yakalamak için canlı doğrulama bandına ve gizli değer taramasının uyarılarına bakın.',
          "YAML'ı kopyalayın ya da indirin ve deponun kök klasörüne .ninedeploy adıyla commit edin.",
        ],
      },
      {
        heading: 'Manifest neleri belirler?',
        bullets: [
          'Çalışma ortamı ve sürümü; kurulum, derleme ve başlatma komutları ya da bir Dockerfile yolu.',
          'Uygulamanın istediği ortam değişkenlerinin adları ve bağlanacak yönetilen veritabanı. Değerler ve gizli değerler dosyaya hiç yazılmaz.',
          'Alan adları; www yönlendirmesi, yanıt başlıkları, IP izin listesi ve hız sınırıyla birlikte.',
          'Port, sağlık kontrolü yolu, yeniden başlatma politikası, CPU ve bellek sınırları ve kopya sayısı.',
          'Otomatik dağıtımın izleyeceği yollar, PR önizleme ayarları, uyarı kuralları ve bildirimler.',
          'Dosyadan alınmayanlar: kancalar, statik site sunumu ve ağ ayarları. Kompakt düzen bunları yalnızca açtığınız dosyada zaten varsa gösterir. Dağıtım onları yok sayar ve logunda bunu belirtir. Panelden ayarlayın.',
        ],
      },
      {
        heading: 'Ne zaman geçerli olur?',
        body: [
          'Servisler manifesti bir sonraki dağıtımda depodan okur. Derleme ve çalıştırma ayarlarında panelde verilen değer geçerlidir, kalanları manifest doldurur; neyin uygulandığını dağıtım logu yazar. Servisin "Manifest ve Traefik" sekmesi sonucu gösterir: çalışan konteynerin compose dosyası, Traefik etiketleri ve Docker ayrıntıları.',
        ],
        tip: 'Manifest zorunlu değildir. Yalnızca panelden ayarlanan servisler çalışmaya devam eder; manifest, aynı kurulumu depodan yeniden oluşturabilmenizi sağlar.',
      },
    ],
    related: [
      { label: 'Servis · Manifest ve Traefik sekmesi', helpId: 'service.manifest' },
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
    ],
  },

  services: {
    title: 'Servisler',
    summary:
      'Bu panelin yönettiği bütün servislerin listesi. Görebildiğiniz tüm çalışma alanlarını ve projeleri kapsar; canlı durumu, etiketleri ve hızlı işlemleri gösterir. Yeni servisler de buradan oluşturulur.',
    sections: [
      {
        heading: 'Servis oluşturmak',
        steps: [
          'Yeni servis düğmesine basın ve kaynağı seçin: bir Git deposu ya da bir konteyner imajı. Herkese açık depo için kimlik bilgisi gerekmez. Özel depo için Kaynaklar sayfasındaki bir kimlik bilgisi gerekir; onu yalnızca operatör kullanabilir.',
          "Git için depoyu ve dalı seçin. Panel kullandığınız framework'ü bulup ayarları önerir; yanlış tahmin ederse derleme aracını değiştirin.",
          'Dağıt düğmesine basın. Kompakt düzende her şey tek sayfadadır, kapalı bölümler ne ayarlı olduğunu söyler. Klasik düzende Hızlı dağıt düğmesine basın ya da adımları geçin. İlk dağıtım imajı derler ve servisi başlatır.',
        ],
      },
      {
        heading: 'Listeyi süzmek',
        body: [
          'Üst çubuktaki Çalışma alanı, Proje ve Etiket filtreleri listeyi daraltır. Aynı filtrede birkaç seçim yaparsanız herhangi birine uyan servisler gelir; farklı filtrelerde seçerseniz hepsine birden uyanlar gelir. Seçiminiz bu tarayıcıda hatırlanır.',
          'Sayfada ayrıca bir arama kutusu, bir hat listesi ve çalışan, durdurulmuş ya da hatalı servisleri seçme alanı vardır. Kompakt düzende servisin ••• düğmesi onu durdurur, başlatır ve loglarını açar.',
        ],
      },
      {
        heading: 'Durumların anlamı',
        bullets: [
          'boşta — oluşturuldu ama henüz çalışmıyor: hiç dağıtılmadı ya da ilk dağıtımı iptal edildi.',
          'dağıtılıyor — bir dağıtım sürüyor. Docker servisi bu sırada normalde eski sürümüyle hizmet vermeye devam eder.',
          'çalışıyor — servis ayakta. Dağıtım başarısız olsa bile eski sürüm sağlıklıysa durum "çalışıyor" kalır; hatayı Dağıtımlar sekmesinde görürsünüz.',
          'uykuda — bir süre ziyaretçisi olmadığı için uyku moduna alındı; bir sonraki istek onu uyandırır.',
          'durduruldu — servis durduruldu; başlat düğmesi onu yeniden çalıştırır.',
          'hata — son dağıtım ya da başlatma başarısız oldu ve panel geri dönebileceği sağlıklı bir eski sürüm bulamadı.',
          'siliniyor — servis kaldırılıyor.',
        ],
        tip: 'Uzun süre "dağıtılıyor" durumunda kalan bir servis genellikle derleniyor ya da sağlık kontrolünü bekliyordur. Log için Dağıtımlar sekmesini açın, Ayarlar bölümündeki sağlık kontrolü yoluna da bakın.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar sekmesi', helpId: 'service.deploys' },
      { label: "Git kaynakları ve webhook'lar", helpId: 'sources' },
      { label: 'Şablonlar (Hub)', helpId: 'hub' },
    ],
  },

  'settings.deploy-freeze': {
    title: 'Ayarlar · Dağıtım dondurma',
    summary:
      'Sürüm haftasında, bir olay sırasında ya da tatilde dağıtımları bekletin. Tüm kurulumu, bir çalışma alanını, bir projeyi ya da bir ortamı dondurabilirsiniz; bir neden yazar, isterseniz bitiş zamanı verirsiniz.',
    sections: [
      {
        heading: 'Dondurma ne yapar?',
        bullets: [
          'Kapsamındaki her dağıtım kuyrukta bekler; onu neyin başlattığı fark etmez: arayüz, API, git push, dağıtım kancası, zamanlama, imaj kontrolü ya da geri alma.',
          'Bekletilen dağıtımın logu, onu hangi dondurmanın neden beklettiğini yazar.',
          'Dondurma bitince ya da kaldırılınca bekleyen dağıtımlar başlar. Hiçbiri silinmez.',
          'Çalışma alanı dondurması, o alanın ortamlarındaki servisleri de kapsar. PR önizlemesi ise bağlı olduğu ana servisle birlikte kapsama girer.',
        ],
        tip: 'Dondurma sırasında geri alma yapacaksanız önce dondurmayı kaldırın; geri almalar da bekletilir.',
      },
    ],
    related: [{ label: 'Servis · Dağıtımlar sekmesi', helpId: 'service.deploys' }],
  },

  'settings.gitops': {
    title: 'Ayarlar · GitOps',
    summary:
      'Bütün kurulum, bir depoda tek bir YAML dosyası olarak: projeler, servisleri (derleme ayarları, birimler ve gizli değer başvurularıyla), alan adları, veritabanları ve proje yetkileri. Panel dosyadan farklı olanları gösterir, fark değişince uyarır, uygulamayı adım adım planlar ve siz isteyince dosyayı uygular.',
    sections: [
      {
        heading: 'Dosya',
        bullets: [
          'Önce version: "1", ardından projects gelir. Her projede slug, name, isteğe bağlı bir çalışma alanı slug\'ı ve açıklama, servisler (slug, name, type, image ya da repoUrl ile branch, port, domains ve servise bağlantı dizesi verilecek veritabanları), veritabanları (slug, engine ve isteğe bağlı version, node, extensions) ve grants yani yetkiler (e-posta ve rol) bulunur.',
          'Dosya yeni bir veritabanını, yazdığınız motor, sürüm, düğüm ve uzantılarla oluşturup başlatır. Zaten var olan veritabanında bunlar olduğu gibi kalır. Parola panelde kalır.',
          `Bir servis şunları da taşıyabilir: volumeMount (kendi veri biriminin bağlandığı yer), build (hiç ayarlanmamış bir derlemeden farklı olan ayarlar; yazmadığınız anahtar yönetilmez), volumes (etiketle belirtilen, servise ait bir birim ya da adıyla belirtilen mevcut bir yönetilen birim; her biri bir yola bağlanır) ve secrets (değerinin tamamı tek bir gizli değer başvurusu olan ortam değişkenleri, örneğin ${REF_VAULT}; başvuru dağıtım sırasında çözülür).`,
          'Yazmadığınız alanlar yönetilmez. Gizli değerler dosyaya yazılmaz: gizli değer içeriyor gibi görünen dosya reddedilir, tek bir başvurudan başka bir şey taşıyan değişken de öyle.',
          'Başlamak ya da panelde yaptığınız değişiklikleri dosyaya geri yazmak için paneli dosya olarak dışa aktarın ve inen dosyayı commit edin.',
        ],
      },
      {
        heading: 'Farklar ve uygulama',
        bullets: [
          'Her fark şu üçünden biridir: yalnızca dosyada, yalnızca panelde ya da farklı. Panel dosyayı, Zamanlanmış kontroller açıkken belirlediğiniz aralıkla ya da Şimdi kontrol et düğmesine bastığınızda okur.',
          'Zamanlanmış bir kontrolde çıkan yeni fark ya da okunamayan dosya, denetim kaydına alert.gitops_drift ya da alert.gitops_failed olarak yazılır. Uyarı alan bildirim kanallarına haber gider.',
          'Uygulamayı planla, uygulamanın çalıştıracağı her adımı ve reddedileceği baştan belli olan adımları nedeniyle listeler; hiçbir şey çalıştırılmaz.',
          'Dosyayı uygula, dosyayı yeniden okur ve sizin yetkilerinizle normal API üzerinden oluşturur ya da günceller; bu yüzden bütün kontroller geçerlidir. Hiçbir şeyi silmez: yalnızca panelde olan, siz kaldırana kadar kalır.',
          'Derleme ayarı, servisin bir sonraki dağıtımında geçerli olur. Birim bağlamak servis için yeni bir dağıtımı kuyruğa alır; dosyada bir etiket yazıyorsa önce birim oluşturulur.',
        ],
      },
    ],
  },

  'settings.image-scanning': {
    title: 'Ayarlar · İmaj taraması',
    summary:
      'Trivy, dağıttığınız imajlarda bilinen zafiyetleri trafik almadan önce arar, çalışan imajları da düzenli aralıklarla yeniden tarar. Varsayılan olarak kapalıdır.',
    sections: [
      {
        heading: 'Nasıl çalışır?',
        bullets: [
          'Panel sunucusunda Trivy geçici bir konteynerde çalışır ve imajı docker save çıktısından okur; Docker soketine hiç erişmez. Zafiyet veritabanı ninedeploy-trivy-cache biriminde tutulur.',
          'Her servis son taramasını Dağıtımlar sekmesinde gösterir: önem derecesine göre sayılar ve en ciddisinden başlayarak bulgular.',
          'Çalışan imajlar belirlediğiniz aralıkla (varsayılan 24 saat) yeniden taranır. Düzeltmesi olan yeni kritik bulgular denetim kaydına image_scan.critical olarak yazılır ve denetim olaylarını alan bildirim kanallarına gönderilir.',
          'Panel sunucusundaki Compose yığınları dağıtımda, çalışan yığın değiştirilmeden önce, ayrıca zamanlamayla ve istek üzerine taranır. Yığındaki her farklı imaj taranır, sonuçlar birleştirilir ve her bulguda ilgili compose servisinin adı yazar. Dağıtım kapısı yığınlara da uygulanır.',
          'Düğümlerdeki Docker servislerini düğümün ajanı (0.18.7 ya da daha yeni, image.scan yeteneğiyle) zamanlamayla ve istek üzerine tarar. Düğümün sahibi bunu NINEDEPLOY_AGENT_IMAGE_SCAN=off ile kapatabilir. Düğüme yapılan docker dağıtımını da trafik almadan önce ajan tarar ve aynı kapı uygulanır. Tarama yapamayan düğüm nedenini kaydeder, dağıtımı engellemez.',
          'Swarm servisi, çalıştırdığı imaj panel sunucusunda varsa orada zamanlamayla ve istek üzerine taranır; dağıtım kapısı uygulanmaz. İmaj orada yoksa tarama sonucu bunu belirtir.',
        ],
      },
      {
        heading: 'Dağıtım kapısı',
        bullets: [
          'Yalnızca raporla: taramalar hiçbir şeyi engellemez.',
          'Kritik bulguları engelle ya da Kritik ve yüksek bulguları engelle: yeni imajında böyle bulgular olan dağıtım trafik almadan başarısız olur, önceki sürüm hizmet vermeyi sürdürür.',
          "Kapı varsayılan olarak yalnızca düzeltilmiş sürümü bulunan bulguları sayar; çünkü taban imajlarda çoğu zaman düzeltilemeyen CVE'ler bulunur.",
          'Yapılamayan bir tarama (örneğin veritabanını güncellemek için ağ yoksa) dağıtımı engellemez; dağıtım logu bunu belirtir. Tek istisna, imajları listelenemeyen ya da sunucuda bulunmayan Compose dağıtımıdır: engelleyen bir kapı onu durdurur.',
        ],
      },
    ],
    related: [{ label: 'Servis · Dağıtımlar sekmesi', helpId: 'service.deploys' }],
  },
};
