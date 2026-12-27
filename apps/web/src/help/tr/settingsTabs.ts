import type { HelpTopic } from '../types.js';

// Unicode escapes per repo convention (see EnvCard.tsx) for the literal reference syntax.
const REF_INFISICAL = '\u0024\u007B\u007Binfisical:KEY\u007D\u007D';
const REF_DOPPLER = '\u0024\u007B\u007Bdoppler:KEY\u007D\u007D';
const REF_VAULT = '\u0024\u007B\u007Bvault:path/to/secret#field\u007D\u007D';
const REF_AWS = '\u0024\u007B\u007Baws:secret-id\u007D\u007D';
const REF_AWS_KEY = '\u0024\u007B\u007Baws:secret-id#jsonKey\u007D\u007D';

/** Turkish help topics for the sections of the Settings page (/settings?section=…). */
export const SETTINGS_TAB_TOPICS_TR: Record<string, HelpTopic> = {
  'settings.account': {
    title: 'Ayarlar · Hesap',
    summary:
      'Panele nasıl giriş yaptığınızla ilgili her şey: parolanız, bağlı tek oturum açma hesaplarınız, geçiş anahtarlarınız, iki adımlı doğrulama ve açık oturumlarınız.',
    sections: [
      {
        heading: 'Burada neler var',
        bullets: [
          'Parola değiştirme — hesabınızın diğer tüm oturumlarını kapatır ve API token\'larınızı siler; token kullanan betiklere yenisini vermeniz gerekir. Geçiş anahtarları geçerli kalır; tanımadığınız varsa kaldırın.',
          'Tek oturum açma — hesabınızı, panelinizin sunduğu bir kimlik sağlayıcısına bağlayın.',
          'Geçiş anahtarları — parmak izi, yüz tanıma veya bir güvenlik anahtarıyla parolasız giriş yapın. Yalnızca kaydettiğiniz adreste çalışırlar. Birden fazla ekleyin; böylece bir cihazı kaybederseniz dışarıda kalmazsınız. İki adımlı doğrulama açıksa eklerken bir kod da istenir.',
          'İki adımlı doğrulama ve panelin dışında saklamanız gereken kurtarma kodları.',
          'Etkin oturumlar — hesabınızla giriş yapılmış tüm cihazları görün, istediğinizi iptal edin.',
        ],
        tip: 'Tanımadığınız bir oturum mu gördünüz? İptal edin ve parolanızı değiştirin. Ardından neler yapıldığını Etkinlik sayfasından kontrol edin.',
      },
      {
        heading: 'İki adımlı doğrulamayı kurma',
        steps: [
          "2FA'yı kur düğmesine basın ve QR kodunu doğrulama uygulamanızla tarayın.",
          "Uygulamadaki 6 haneli kodu girin ve 2FA'yı etkinleştir düğmesine basın.",
          'Kurtarma kodlarını güvenli bir yerde saklayın. Yalnızca bir kez gösterilirler ve her biri doğrulama kodu yerine bir kez kullanılabilir.',
          'Bundan sonra girişte paroladan sonra bir kod da istenir.',
        ],
        tip: 'Telefonunuzu mu değiştirdiniz? Doğrulama uygulamasını değiştir düğmesine basın ve eski uygulamadaki kodu girin; eski uygulama artık yoksa bir kurtarma kodu girin. Yenisinden bir kod onaylayana kadar eski uygulama çalışmaya devam eder.',
      },
    ],
    related: [
      { label: 'Ayarlar · Güvenlik', helpId: 'settings.security' },
      { label: 'Kullanıcılar (paneldeki hesaplar)', helpId: 'users' },
    ],
  },

  'settings.appearance': {
    title: 'Ayarlar · Görünüm',
    summary:
      'Panelin size nasıl göründüğü: dil, tema, düzen ve vurgu rengi. Seçimleriniz bu tarayıcıda saklanır; diğer kullanıcılarda hiçbir şey değişmez.',
    sections: [
      {
        heading: 'Seçenekler',
        bullets: [
          'Dil — panelin ve bu yardımın dili.',
          'Tema — Koyu veya Açık. Sağ üstteki düğmeyle de hızlıca değiştirebilirsiniz.',
          'Düzen — varsayılan Kompakt düzen, az kullanılan sekme ve ayarları geri planda tutar; Klasik düzen tüm sekme ve ayarları gösterir.',
          'Vurgu rengi — arayüzün her yerinde seçili ve etkin öğelerin rengini değiştirir.',
        ],
      },
    ],
    related: [{ label: 'Ayarlar · Hesap', helpId: 'settings.account' }],
  },

  'settings.security': {
    title: 'Ayarlar · Güvenlik',
    summary:
      "API token'larınız, panele kimlerin kaydolabileceği, panelin kendi alan adı ve sertifikaları. Operatörler ayrıca oluşturulmuş tüm kimlik bilgilerini, panele girebilecek adreslerin listesini ve terminal sınırlarını burada bulur.",
    sections: [
      {
        heading: "API token'ları",
        bullets: [
          "Token; CLI, CI işleri, betikler ve MCP istemcilerinin sizin adınıza işlem yapmasını sağlar. Yalnızca verdiğiniz erişimi kullanabilir.",
          'Her entegrasyon için ayrı bir token oluşturun, ne zaman sona ereceğini seçin ve işiniz bitince iptal edin.',
          'Token yalnızca bir kez, oluşturduğunuz anda gösterilir; hemen kopyalayın.',
        ],
        tip: 'Parola, iki adımlı doğrulama, geçiş anahtarları ve oturumlar Hesap bölümündedir.',
      },
      {
        heading: 'Kayıt, alan adı ve sertifikalar',
        bullets: [
          'Açık kayda izin ver — kapalıyken yalnızca mevcut kullanıcılar giriş yapabilir.',
          "ACME hesap e-postası — Let's Encrypt sertifikaları için gereklidir. Girmezseniz SSL kullanan alan adları, tarayıcıların uyarı verdiği kendinden imzalı bir sertifika alır.",
          'NineDeploy Paneli alan adı — paneli kendi alan adınızda, SSL ile açar. Önce alan adının DNS kaydını bu sunucuya yönlendirin.',
          "DNS doğrulaması (joker SSL) — DNS sağlayıcınızın API token'ıyla tek bir sertifika, doğrudan alt alan adlarının hepsini (*.example.com) kapsar.",
          'Şablon kayıt kaynağı — Hub için kendi şablon listenizin adresi. Uzaktaki bir liste 6 saatte bir yenilenir.',
          'Panel erişimi (operatörler) — panele yalnızca listelediğiniz adreslerden giriş yapılabilir.',
          "Otomatik URL'ler (operatörler) — her servis, siz alan adı ayarlamadan önce, dağıtıldığında kendine ait bir URL alır.",
        ],
      },
      {
        heading: 'Kimlik bilgileri (operatörler)',
        bullets: [
          "Panelin tüm üyeler ve servisler için oluşturduğu her token, anahtar ve gizli değer tek listededir: API token'ları, SCIM token'ları, CI runner'ları, düğüm agent'ları, registry webhook'ları, hata toplama anahtarları, dağıtım kancaları, durum rozetleri ve düğüm kaydı gizli değeri.",
          'Her satır; sahibini, ne kadar eski olduğunu, hâlâ çalışıp çalışmadığını ve panel izliyorsa en son ne zaman kullanıldığını gösterir. Değerin kendisi hiçbir zaman gösterilmez.',
          'Nasıl yenilenir sütunu, kimin nerede yenileyebileceğini söyler: adına çalıştığı üye, ait olduğu servisin bir üyesi veya bir operatör.',
          'İptal et, kime ait olursa olsun kimlik bilgisini hemen geçersiz kılar. Önce sahibine haber verin: panel yerine yenisini oluşturmaz. Bir düğümün gizli değeri buradan iptal edilmez; düğüm silinince o da silinir.',
        ],
        tip: 'En eskilerden ve hiç kullanılmamış olanlardan başlayın: ilk yenilenmesi gereken, kimsenin ne olduğunu hatırlamadığı kimlik bilgisidir.',
      },
      {
        heading: 'Terminaller (operatörler)',
        bullets: [
          'Sunucu kabukları başlangıçta kapalıdır. Bunları açarken parolanız sorulur; her sunucu kabuğu oturumunda da yeniden sorulur.',
          'Panelin ortam değişkenlerinde NINEDEPLOY_HOST_TERMINAL=off varsa, buradaki ayar ne olursa olsun sunucu kabuğu açılamaz.',
          'Boşta kalma zaman aşımı, en uzun oturum süresi, panel genelindeki oturum sınırı ve geçmişin saklanma süresi tüm terminaller için geçerlidir.',
        ],
      },
    ],
    related: [
      { label: 'Terminal oturumları', helpId: 'terminals' },
      { label: 'Ayarlar · SSO ve OIDC', helpId: 'settings.sso' },
      { label: 'Etkinlik (denetim kaydı)', helpId: 'activity' },
    ],
  },

  'settings.sso': {
    title: 'Ayarlar · SSO ve OIDC',
    summary:
      'OpenID Connect, GitHub veya SAML ile harici bir kimlik sağlayıcısı üzerinden giriş ve sağlayıcıdaki kullanıcılar için otomatik hesap açma.',
    sections: [
      {
        heading: 'Sağlayıcı bağlama',
        steps: [
          'Sağlayıcı ekle düğmesine veya Hızlı ekle düğmelerinden birine basın ve bir slug seçin: google gibi kısa bir ad.',
          'Sağlayıcınızda (Authentik, Keycloak, Auth0, Google, …) bir OIDC uygulaması oluşturun. Yönlendirme adresi (redirect URI), panel adresinizin sonuna /v1/auth/oidc/<slug>/callback eklenmiş hâlidir; panel bu adresi göstermez.',
          "Sağlayıcı URL'sini, istemci kimliğini ve istemci gizli anahtarını forma girin. GitHub için sağlayıcı URL'si gerekmez.",
          "Giriş sayfasında SSO'yu etkinleştir seçeneğini işaretli bırakın ve Sağlayıcı oluştur düğmesine basın. Giriş sayfasına yeni bir giriş düğmesi eklenir.",
        ],
      },
      {
        heading: 'Nasıl çalışır',
        bullets: [
          'Yeni bir sağlayıcıda otomatik kayıt işaretli gelir: sağlayıcının kabul ettiği herkes, ilk girişinde panelde bir hesap edinir. İzin verilen e-posta alan adlarını doldurun veya paneliniz herkese açık değilse işareti kaldırın.',
          'SSO ile ilk kez giren kullanıcı, kendi kişisel çalışma alanıyla başlar. Servislerinizi görebilmesi için onu kendi çalışma alanınıza davet edin.',
          'SAML sağlayıcıları sayfanın alt kısmından eklenir. Bunlar hesap açmaz; kullanıcının panelde önceden bir hesabı olmalıdır.',
          'SCIM ile kimlik sağlayıcısı, bir çalışma alanına kullanıcı ekleyip çıkarabilir.',
        ],
        tip: 'Parolası çalışan en az bir operatör hesabı bulundurun. Yalnızca SSO kullanırsanız, sağlayıcı çöktüğünde kimse panele giremez.',
      },
    ],
    related: [
      { label: 'Ayarlar · Güvenlik', helpId: 'settings.security' },
      { label: 'Çalışma alanları', helpId: 'workspaces' },
    ],
  },

  'settings.integrations': {
    title: 'Ayarlar · Entegrasyonlar',
    summary:
      "NineDeploy'un bağlandığı dış hizmetler: bir kasa sağlayıcısı (Infisical veya Doppler), Vault/OpenBao ve AWS Secrets Manager gibi gizli değer yöneticileri ve alan adlarınız için kayıt oluşturan DNS sağlayıcıları.",
    sections: [
      {
        heading: 'Kasa sağlayıcısı',
        body: [
          `Infisical veya Doppler'ı burada ayarlayın. Ardından herhangi bir servisin ortam değişkenlerinde ${REF_INFISICAL} veya ${REF_DOPPLER} yazarak gizli değerleri kullanın. Değerler dağıtım sırasında alınır; panel açık hâllerini hiçbir zaman saklamaz.`,
        ],
        tip: 'Okunamayan bir gizli değer, dağıtımı nedenini açıkça belirten bir mesajla başarısız yapar. Kimlik bilgilerini kaydedin, ardından Bağlantıyı test et düğmesine basın.',
      },
      {
        heading: 'İzin verilen çalışma alanları',
        body: [
          'Gizli değer referansları tüm panelin kimlik bilgilerini kullanır. Bu yüzden onları yalnızca bir operatöre ait olan veya burada işaretli bir çalışma alanındaki servisler kullanabilir. Diğer servislerde dağıtım başarısız olur.',
        ],
      },
      {
        heading: 'DNS kayıtları',
        bullets: [
          'Bir DNS sağlayıcısı ayarladığınızda panel, servise alan adı eklediğinizde DNS kaydını oluşturur; alan adını silince kaydı da siler.',
          'Cloudflare, Route 53, OVH, Porkbun ve Hetzner bu sayfada ayarlanır. Aynı anda yalnızca bir sağlayıcı etkin olur. Namecheap anahtarları kaydedilebilir ama henüz kullanılmaz.',
          'DNS kaydı oluştur kartıyla tek bir kaydı elle ekleyebilirsiniz.',
        ],
        tip: "Joker sertifikalar ve Hub'ın şablon kaynağı Güvenlik bölümündedir.",
      },
    ],
    related: [
      { label: 'Servis · Ortam (kasa referansları)', helpId: 'service.environment' },
      { label: 'Servis · Ağ ve alan adları', helpId: 'service.network' },
      { label: 'Hub (şablonlar)', helpId: 'hub' },
      { label: 'Gizli değer yöneticileri (Vault, AWS)', helpId: 'settings.secret-managers' },
    ],
  },

  'settings.secret-managers': {
    title: 'Ayarlar · Gizli değer yöneticileri',
    summary:
      'HashiCorp Vault / OpenBao (KV v2), AWS Secrets Manager ve diğerleri. Bir operatör bunları Entegrasyonlar altında ayarlar. Infisical / Doppler sağlayıcısıyla birlikte çalışırlar; referansların yerine gerçek değerler dağıtım sırasında konur.',
    sections: [
      {
        heading: 'Referans nasıl yazılır',
        bullets: [
          `${REF_VAULT}: bir KV v2 gizli değerinin tek bir alanı. Yol, ayarladığınız bağlama noktasına (mount) göre yazılır.`,
          `${REF_AWS}: bir gizli değerin SecretString içeriğinin tamamı. Adını veya tam ARN'sini yazabilirsiniz.`,
          `${REF_AWS_KEY}: JSON biçimindeki bir SecretString içinden tek bir anahtar.`,
          'Google Secret Manager, Azure Key Vault, 1Password ve panel sunucusunda çalışan bir komut da kullanılabilir; her referansın nasıl yazılacağı sayfada gösterilir.',
        ],
        tip: 'Bu sağlayıcılardan biri ayarlanmamışsa veya devre dışıysa referansları olduğu gibi kalır ve dağıtım logunda uyarı çıkar. Bu durumda konteynere gizli değer yerine referans metni gider.',
      },
      {
        heading: 'Kimlik bilgileri',
        bullets: [
          'Vault: bir token (yenilenmediği için periyodik token kullanın) veya AppRole için rol kimliği ve Secret ID. Enterprise / OpenBao ad alanları desteklenir.',
          'AWS: erişim anahtarı kimliği ve gizli erişim anahtarı. İsterseniz bir rol de üstlenebilir (harici kimlikle birlikte). Instance ve ECS rolleri desteklenmez.',
          'Kaydedilen kimlik bilgileri bir daha gösterilmez; saklanan değeri korumak için alanı boş bırakın. Bağlantıyı test et düğmesi bunların çalıştığını doğrular; isterseniz bir yoklama yolunu veya yoklama gizli değerini de okur.',
          "Adresler https olmalıdır. http kullanan veya özel IP'deki bir Vault için NINEDEPLOY_ALLOW_PRIVATE_EGRESS=1 gerekir.",
        ],
      },
      {
        heading: 'Referansları kimler kullanabilir',
        body: [
          'Aynı sayfadaki "İzin verilen çalışma alanları" listesi tüm sağlayıcılar için geçerlidir. Referansları yalnızca bir operatöre ait olan veya izin verilen bir çalışma alanındaki servisler kullanabilir.',
        ],
      },
    ],
    related: [
      { label: 'Ayarlar · Entegrasyonlar', helpId: 'settings.integrations' },
      { label: 'Servis · Ortam (kasa referansları)', helpId: 'service.environment' },
    ],
  },

  'settings.ai': {
    title: 'Ayarlar · Yapay Zekâ Teşhisi',
    summary:
      'Kendi anahtarınızla kullanırsınız: tüm panel için tek bir yapay zekâ sağlayıcısı, model ve API anahtarı. Başarısız dağıtımları açıklar ve çalışan bir servisin loglarını yorumlar.',
    sections: [
      {
        heading: 'Kurulum',
        bullets: [
          'Sağlayıcı — Claude (Anthropic) veya OpenAI uyumlu herhangi bir adres: OpenAI, bir ağ geçidi ya da yerel bir model sunucusu.',
          'Temel URL — bu hizmetin adresi. Claude için boş bırakabilirsiniz.',
          'Model — sağlayıcının beklediği model adı.',
          'API anahtarı — şifreli saklanır; form onu bir daha göstermez. Kayıtlı anahtarı korumak için boş bırakın.',
        ],
        tip: 'Logun son kısmı, bilinen gizli değerler maskelenerek sağlayıcıya gönderilir. Maskeleme bazılarını kaçırabilir; loglarınızı emanet edebileceğiniz bir sağlayıcı seçin.',
      },
      {
        heading: 'Nerede kullanılır',
        bullets: [
          'Hatayı teşhis et — dağıtımı başarısız olan servisin Dağıtımlar sekmesinde.',
          'Analiz et — bir servisin çalışma zamanı loglarında.',
          'Tetiklenen alarmları incele — burada işaretlerseniz, bir servisin uyarı kuralı tetiklendiğinde logları okunur ve yanıt İzleme sayfasında kuralın altında görünür.',
          'Anahtarın bütçesinden harcadığı için yalnızca operatörler ve bir operatörün sahibi olduğu çalışma alanının üyeleri kullanabilir.',
        ],
      },
    ],
    related: [{ label: 'Servis · Dağıtımlar', helpId: 'service.deploys' }],
  },

  'settings.notifications': {
    title: 'Ayarlar · Bildirimler',
    summary:
      'Panelin size nereden haber vereceği: Telegram, Discord, Slack, Microsoft Teams, e-posta, ntfy, Matrix, PagerDuty veya webhook gibi kanallar ve her birine hangi olayların gideceği.',
    sections: [
      {
        heading: 'Kanal ekleme',
        steps: [
          "+ Kanal ekle düğmesine basın, hizmeti seçin ve token'ını, adresini veya webhook URL'sini girin.",
          'Hangi olayları alacağını seçin: dağıtımlar, uyarılar, veritabanları, alan adları, yedekler ve diğerleri.',
          'Bir test bildirimi gönderin. Uyarıların işe yaraması için önce bu bildirimin size ulaşması gerekir.',
        ],
      },
      {
        heading: 'Kanalları yönetme',
        bullets: [
          'Duraklatma, kanalı silmeden durdurur.',
          'Olay filtresi kanala nelerin gideceğini belirler; boş filtre tüm olaylar demektir.',
        ],
      },
      {
        heading: 'Uyarı kuralları',
        bullets: [
          'Bunları burada değil, İzleme sayfasında oluşturursunuz.',
          'Kural; CPU, bellek, disk veya bir sertifikanın kalan günü gibi bir değeri izler.',
          'Değer sınırın dışında kalırsa bir bildirim, normale dönünce bir bildirim daha alırsınız. Bunlar, filtresi uyarılara izin veren tüm etkin kanallara gider.',
        ],
        tip: 'Sakin bir kanal, gürültülü on kanaldan iyidir. Sertifika ve disk uyarılarıyla başlayın; gerçekten ilgilenecekseniz yenilerini ekleyin.',
      },
    ],
    related: [
      { label: 'İzleme', helpId: 'monitoring' },
      { label: 'Ayarlar · Entegrasyonlar', helpId: 'settings.integrations' },
    ],
  },

  'settings.log-drains': {
    title: 'Ayarlar · Log Aktarımları',
    summary:
      'Konteyner loglarının bir kopyasını panel dışındaki bir sisteme gönderin: Grafana Loki, Datadog, Elasticsearch, Splunk, syslog veya kendi HTTP adresiniz. Logları panelde okumaya da devam edebilirsiniz.',
    sections: [
      {
        heading: 'Log aktarımı ekleme',
        steps: [
          'Log aktarımı ekle düğmesine basın, hedef türünü seçin ve adresi (gerekiyorsa anahtarı da) girin.',
          'Tek bir servis seçin veya tüm servisler seçeneğini bırakın.',
          'Log aktarımını kaydet düğmesine basın. Aktarım hemen etkin olur.',
          'Satırındaki Bağlantıyı test et düğmesine basın, ardından log satırlarının hedefinize ulaştığını kontrol edin.',
        ],
      },
      {
        heading: 'Neler gönderilir',
        body: [
          'Docker ve Compose servislerinin çalışan konteynerlerinin yazdığı çıktı. Compose servislerinde yalnızca birincil konteynerin çıktısı gider. Derleme logları ve veritabanı logları panelde kalır.',
          'Hedef yanıt vermezse loglar şifreli olarak bekletilir ve sonra yeniden gönderilir; aktarımın satırı bunu gösterir.',
        ],
        tip: 'Aktarım yalnızca konteynerin yazdığını gönderir. Servis hiç log yazmıyorsa, hedefe bir şey gelmemesi aktarımın bozuk olduğu anlamına gelmez.',
      },
    ],
    related: [
      { label: 'Servis · Etkinlik logları', helpId: 'service.activity' },
      { label: 'Veritabanı · Loglar', helpId: 'database.logs' },
    ],
  },

  'settings.storage': {
    title: 'Ayarlar · Depolama ve Temizlik',
    summary:
      'Bu sunucunun diskinin ne kadar dolu olduğu ve yoğun çalışan bir panelin diski doldurmasını önleyen otomatik Docker temizliği.',
    sections: [
      {
        heading: 'Otomatik temizlik',
        bullets: [
          'Panel diski her saat kontrol eder ve doluluk eşiği aşınca temizlik yapar (siz değiştirmedikçe %85).',
          'Azami yaş; yeni imajları, derleme katmanlarını ve durdurulmuş konteynerleri korur. Yalnızca bundan eski olanlar silinir (168 saat = 7 gün).',
          'Temizlik hedefleri — kullanılmayan Docker imajları, derleme önbelleği, durdurulmuş konteynerler ve kullanılmayan adsız birimler. Bu sunucudaki başka programların durdurulmuş konteynerleri de silinir; panelden durdurduğunuz servisler kalır. Birimler başlangıçta kapalıdır ve yaş sınırı onları korumaz.',
          'Değişikliklerinizi saklamak için Temizlik ayarlarını kaydet düğmesine basın.',
        ],
      },
      {
        heading: 'Disk zaten dolduysa',
        steps: [
          'Şimdi temizle düğmesine basın. Kayıtlı hedefleri ve yaş sınırını kullanır, önce sorar.',
          'Yeterince yer açılmadıysa daha düşük bir azami yaş kaydedin ve yeniden çalıştırın.',
          'Birimler sayfasında, artık gerekmeyen saklanan birimleri silin.',
          'Aynı şey tekrarlanmasın diye otomatik temizliği açık bırakın.',
        ],
        tip: 'Tekrarlanan dağıtımları hızlı yapan şey derleme önbelleğidir. Acil durumda temizleyin, ama azami yaşı onu hep silecek kadar düşürmeyin.',
      },
    ],
    related: [
      { label: 'Docker sayfası', helpId: 'docker' },
      { label: 'İzleme', helpId: 'monitoring' },
    ],
  },

  'settings.firewall': {
    title: 'Ayarlar · Güvenlik duvarı (UFW)',
    summary:
      "Sunucunun kendi güvenlik duvarı: UFW'yi açıp kapatın ve gelen bağlantılar için port kurallarını yönetin. Bu ayarlar doğrudan sunucuyu etkiler; yanlış bir kural sunucuya erişiminizi tamamen kesebilir. UFW kurulu bir Linux sunucu gerekir.",
    sections: [
      {
        heading: 'Güvenli kullanım',
        steps: [
          'SSH, 22 dışında bir port kullanıyorsa önce o porta izin verin. Güvenlik duvarını etkinleştirdiğinizde panel 22 portunu ve kendi portunu kendisi açar.',
          'VPS Profilini Uygula düğmesine basın: 22, 80 ve 443 portlarına izin verir ve güvenlik duvarını açar. Bundan sonra diğer portlara gelen bağlantılar engellenir.',
          'Gerektikçe kural ekleyin veya silin; panel bunları sunucuya hemen uygular.',
        ],
      },
      {
        heading: 'Neleri kapsamaz',
        body: [
          "Bir konteynerin sunucuda yayınladığı portları Docker, UFW'den önce açar: buradaki bir kural onları kapatmaz. Port eşlemesini kaldırın veya serviste o porta bir izin listesi tanımlayın.",
          'Servisler birbirleriyle iç Docker ağı üzerinden konuşur; bunun için kural gerekmez.',
        ],
        tip: "UFW'yi yalnızca elinizde çalışan bir konsol veya yedek SSH erişimi varken etkinleştirin. Güvenlik duvarı sizi dışarıda bırakırsa sunucuya da ulaşamazsınız.",
      },
    ],
    related: [
      { label: 'Traefik (dışarıya açık giriş noktası)', helpId: 'traefik' },
      { label: 'Tüneller (port açmadan)', helpId: 'tunnels' },
    ],
  },

  'settings.config': {
    title: 'Ayarlar · Yapılandırma Merkezi',
    summary:
      'Panelin tamamı için, eklentilere göre gruplanmış anahtar-değer ayarları: eklentilerin okuduğu ayarlar tek yerde.',
    sections: [
      {
        heading: 'Kullanım',
        bullets: [
          'Bir eklentinin tanımladığı ayarların türü vardır: metin, sayı, evet/hayır veya JSON gibi. Yeni Ayar ile kendi eklediğiniz anahtar düz metindir.',
          'Gizli olarak işaretlenen ayar şifreli saklanır ve siz gösterene kadar maskeli görünür.',
          'Kaydettiğiniz değer, eklenti onu bir sonraki okuyuşunda kullanılır.',
          'Hiçbir şeyin okumadığı bir anahtarın etkisi olmaz; yalnızca bir eklenti istediğinde ekleyin.',
        ],
        tip: 'Bir ayarın kendi sayfası varsa oradan değiştirin. Yapılandırma Merkezi, sayfası olmayan ayarlar içindir.',
      },
    ],
    related: [
      { label: 'Ayarlar · Sistem', helpId: 'settings.system' },
      { label: 'Ayarlar · Eklentiler', helpId: 'settings.plugins' },
    ],
  },

  'settings.plugins': {
    title: 'Ayarlar · Eklentiler',
    summary:
      'Paneli genişletin: kurulu eklentileri görün; yeni sayfalar, menü öğeleri veya entegrasyonlar ekleyen resmî ya da topluluk eklentilerini kurun.',
    sections: [
      {
        heading: 'Eklentileri yönetme',
        bullets: [
          'Pazar Yerine Göz At, kurabileceğiniz eklentileri listeler. Eklentileri yalnızca operatörler kurabilir, devre dışı bırakabilir veya kaldırabilir.',
          'Menü öğesi ekleyen eklentiler, kurulduktan sonra kenar çubuğunda Eklentiler başlığı altında görünür.',
          'Devre dışı bırakmak eklentiyi durdurur, ayarlarını korur. Eklentiyi Kaldır ise kaydettiği ayarları da siler.',
          'Üçüncü taraf eklentilere, sunucunuzda çalıştıracağınız herhangi bir kod kadar dikkatli yaklaşın.',
        ],
      },
    ],
    related: [
      { label: 'Ayarlar · Yapılandırma Merkezi', helpId: 'settings.config' },
      { label: 'Hakkında', helpId: 'about' },
    ],
  },

  'settings.system': {
    title: 'Ayarlar · Sistem',
    summary:
      'Panelin sürümü ve üzerinde çalıştığı sunucu: sunucu kaynakları, imajların kapladığı yer, size hangi güncellemelerin sunulacağı ve işletim sisteminin güvenlik güncellemeleri.',
    sections: [
      {
        heading: 'Burada neler var',
        bullets: [
          'Kurulu sürüm ve daha yeni bir sürümün çıkıp çıkmadığı.',
          'Güncelleme kanalı — Her sürüm seçeneği yeni sürümleri çıktığı anda sunar; Stable, güvenlik düzeltmeleri dışında yedi gün bekler.',
          'İşletim sistemi güvenlik güncellemeleri — sunucunun kendisinde bekleyenler.',
          'Sunucunun CPU, bellek ve disk kullanımı ile Docker imajlarının kapladığı yer.',
        ],
      },
      {
        heading: 'Paneli güncelleme',
        steps: [
          'Hakkında sayfasında veya yeni sürüm çıkınca beliren bildirim çubuğunda Güncelle ve Yeniden Başlat düğmesine basın.',
          'Onaylayın. Panel veritabanının bir kopyasını alır, yeni sürümü kurar ve yeniden başlar; sayfa kendiliğinden yeniden bağlanır.',
          'Ardından Hakkında sayfasında sürümü kontrol edin.',
        ],
        tip: 'Güncellemeyi sakin bir saatte yapın: panel yaklaşık 5–15 dakika kapalı kalır, dağıtılmış servisleriniz ise çalışmaya devam eder.',
      },
    ],
    related: [
      { label: 'Hakkında (sürüm ve değişiklikler)', helpId: 'about' },
      { label: 'Yedekler', helpId: 'backups' },
      { label: 'Ayarlar · Taşıma', helpId: 'settings.migration' },
    ],
  },

  'settings.panel-backup': {
    title: 'Ayarlar · Panel yedeği',
    summary:
      'Panelin kendisinin zamanlanmış yedekleri: veritabanı, ana anahtar, .env ve Traefik yapılandırması. Yedekler bir kurtarma parola ifadesiyle şifrelenir ve bir S3 yedek hedefinde saklanır.',
    sections: [
      {
        heading: 'Etkinleştirme',
        steps: [
          'Yedekler sayfasındaki Harici hedefler altından S3 uyumlu bir bucket ekleyin.',
          'Burada bu hedefi seçin, zamanlamayı (5 alanlı cron) ve kaç yedek saklanacağını belirleyin.',
          'En az 12 karakterlik bir kurtarma parola ifadesi belirleyin ve bir parola yöneticisinde saklayın; bu sunucuda SAKLAMAYIN.',
          'Zamanlanmış yedeklemeler anahtarını açın ve Panel yedekleme ayarlarını kaydet düğmesine basın.',
          'Bir kez "Şimdi yedekle" düğmesine basın ve yedeklemenin başarıyla bittiğini kontrol edin.',
        ],
        tip: 'Kurtarma parola ifadesi olmadan hiç kimse bir panel yedeğini açamaz. İfadeyi sonradan değiştirirseniz bu yalnızca yeni yedekleri etkiler.',
      },
      {
        heading: 'Yeni bir sunucuya geri yükleme',
        steps: [
          "NineDeploy'un aynı (veya daha yeni) sürümünü kurun ve giriş yapın.",
          "Yedekler sayfasındaki Harici hedefler altından aynı bucket'ı ekleyin.",
          'Bu bölümü açın, o hedefteki yedekleri listeleyin, birini seçin ve parola ifadesini girerek geri yükleyin. Yeni paneldeki her şeyin yerini yedek alır.',
          "NineDeploy'u yeniden başlatın. Panel olmadan yapmak isterseniz önce `ninedeploy system panel-backup decrypt`, ardından `ninedeploy system import` komutunu çalıştırın.",
        ],
        tip: 'Panel ana anahtarını NINEDEPLOY_MASTER_KEY üzerinden okuyorsa yedekte bu anahtar bulunmaz. Onu da parola ifadesiyle birlikte saklayın.',
      },
      {
        heading: 'Neler dahil değil',
        body: [
          'Uygulama birimleri ve panelin yönettiği veritabanlarının verileri kendi yedekleriyle korunur (Yedekler sayfası). Docker imajları, yeniden dağıtımda tekrar derlenir veya indirilir.',
        ],
      },
    ],
    related: [
      { label: 'Ayarlar · Taşıma', helpId: 'settings.migration' },
      { label: 'Yedekler', helpId: 'backups' },
    ],
  },

  'settings.migration': {
    title: 'Ayarlar · Taşıma',
    summary:
      'Panelin tamamını tek bir dosyaya aktarın ve başka bir sunucuda içe aktarın: veritabanı, şifreleme anahtarı, Traefik yapılandırması ve .env.',
    sections: [
      {
        heading: 'Paneli dışa aktarma',
        steps: [
          'Yedeği dışa aktar düğmesine basın; tarayıcınız panelin tüm durumunu içeren tek bir dosya indirir.',
          'Dosyayı bu sunucunun dışında bir yerde saklayın. Verileriniz de gerekiyorsa veritabanı ve birim yedeklerini yanına ekleyin.',
        ],
        tip: 'Dosya şifreli değildir ve panelin şifreleme anahtarını içerir; onu bir parola gibi koruyun.',
      },
      {
        heading: 'Yeni sunucuya içe aktarma',
        steps: [
          "Hedef sunucuya NineDeploy'un aynı (veya daha yeni) sürümünü kurun.",
          'Yedeği içe aktar düğmesine basın ve dosyayı seçin. O sunucudaki panelde bulunan her şeyin yerini alır.',
          "NineDeploy'u yeniden başlatın.",
          'Verileri yedeklerinizden (veritabanı ve birim yedekleri) geri getirin ve servislerin başladığını kontrol edin.',
        ],
        tip: 'Panel ile verileriniz ayrı taşınır: bu dosyada kurulumunuz vardır, uygulama ve veritabanı verileriniz ise Yedekler sayfasındadır.',
      },
    ],
    related: [
      { label: 'Ayarlar · Sistem', helpId: 'settings.system' },
      { label: 'Ayarlar · Panel yedeği', helpId: 'settings.panel-backup' },
      { label: 'Yedekler', helpId: 'backups' },
    ],
  },

  'settings.ci-runners': {
    title: "Ayarlar · CI runner'ları",
    summary:
      "Servislerin CI işlerini çalıştıran makineler. Runner, kendine ait bir token'la panele HTTPS üzerinden bağlanıp işleri alır; panel hiçbir zaman runner'a bağlanmaz.",
    sections: [
      {
        heading: 'Burada neler var',
        bullets: [
          'Bir ad, etiketler (örneğin linux ve x64) ve aynı anda kaç iş çalıştıracağını (1 ile 32 arası) girerek runner ekleyin.',
          "Token yalnızca bir kez gösterilir; panel onun sadece özetini (hash) saklar. Runner'ı kendi makinesinde, CI runner kılavuzunda gösterildiği gibi bu token'la başlatın.",
          'Runner için ayrı bir makine kullanın: işler, o makinenin ağından ulaşılabilen her yere erişebilir.',
          "Liste, hangi runner'ların çevrim içi olduğunu, yani son 90 saniye içinde görüldüğünü gösterir ve kendiliğinden yenilenir.",
          "Her iş belirli etiketler ister. Bir runner'ın o işi alabilmesi için bu etiketlerin hepsine sahip olması gerekir.",
          'İptal ettiğiniz runner artık iş almaz; o sırada çalıştırdığı işler kuyruğa geri döner.',
        ],
        tip: "Dağıtımdan önce CI'ın geçmesini bekliyorsanız en az bir runner çevrim içi olmalıdır; yoksa dağıtımlar bekler.",
      },
    ],
    related: [{ label: 'Ayarlar · Dağıtım dondurma', helpId: 'settings.deploy-freeze' }],
  },
};
