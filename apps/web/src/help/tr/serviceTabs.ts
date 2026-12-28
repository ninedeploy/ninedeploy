import type { HelpTopic } from '../types.js';

// Written with unicode escapes (repo convention — see EnvCard.tsx) so the
// literal `${{…}}` vault syntax does not trip lint/suspicious/noTemplateCurlyInString.
const REF_INFISICAL = '\u0024\u007B\u007Binfisical:KEY\u007D\u007D';
const REF_DOPPLER = '\u0024\u007B\u007Bdoppler:KEY\u007D\u007D';

/** Turkish twin of topics/serviceTabs.ts: the tabs of a single service (/services/:id?tab=…). */
export const SERVICE_TAB_TOPICS_TR: Record<string, HelpTopic> = {
  'service.overview': {
    title: 'Servis · Genel bakış',
    summary:
      'Bir servisi açtığınızda karşınıza gelen sekme: konteynerin anlık durumu, kaynak kullanımı ve son dağıtımın durumu. Günlük “çalışıyor mu, sorun var mı?” kontrolü için gereken her şey burada.',
    sections: [
      {
        heading: 'Hızlı işlemler',
        bullets: [
          'Başlat, Durdur ve Yeniden başlat, mevcut konteyneri yeniden derleme yapmadan yönetir. Başlat, Dağıt düğmesinin yanındadır; Durdur ve Yeniden başlat, Servis işlemleri menüsündedir (… düğmesi). Klasik düzende üçü de sayfanın üstündedir.',
          'Dağıt, yeni bir derleme başlatır ve yeni sürümü yayına alır (geçmiş ve geri alma için Dağıtımlar sekmesine bakın).',
          'Adın altındaki adres, servisi yeni sekmede açar. Birden fazla alan adı varsa ya da Klasik düzendeyseniz Siteyi aç düğmesine basın.',
          'Canlı log, Loglar sekmesindedir; Servis işlemleri → Kabuk aç, konteynerin içindeki kabuğa götürür. Klasik düzende Çalışma logları ve Exec sayfanın üstündedir.',
          'Servis işlemleri menüsündeki Klonla, servisin yapılandırmasını ve ortam değişkenlerini yeni bir servise kopyalar.',
        ],
      },
      {
        heading: 'Bu sekme nasıl okunur?',
        bullets: [
          'Durum, konteynerin halini gösterir: çalışıyor, durduruldu, dağıtılıyor, hata veya boşta.',
          'CPU yükü ve bellek kullanımı anlıktır; bir bellek sınırı varsa değerin yanında, geçmiş ise altında görünür.',
          'Ayrıntılar bölümünde port, sağlık kontrolü adresi, sınırlar ve kopya sayısı yazar (Klasik düzende Çalışma zamanı ve mimari kartı).',
          'Depodan derlenen servislerde Depo içeriği, son analizin bulduklarını gösterir.',
        ],
      },
      {
        heading: 'Bir sorun varsa',
        steps: [
          'Dağıtımlar sekmesine bakın: son dağıtım başarısız mı oldu, neden (derleme logu)?',
          'Konteynerin çıktısını görmek için Loglar sekmesini açın (Klasik düzende sayfanın üstündeki Çalışma logları düğmesi).',
          'Ayarlar sekmesindeki Sağlık kontrolü yolunun, uygulamanızın yanıt verdiği bir adres olduğunu doğrulayın.',
        ],
        tip: 'Yeni sürüm başarısız olduğunda çoğu zaman öncekisi yayında kalır ve servis hâlâ “çalışıyor” görünür. Bu yüzden yalnızca duruma değil, son dağıtıma da bakın.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Servis · Loglar', helpId: 'service.activity' },
      { label: 'İzleme', helpId: 'monitoring' },
    ],
  },

  'service.terminal': {
    title: 'Servis · Terminal ve Exec',
    summary:
      'Çalışan konteynerin içinde etkileşimli bir kabuk açar. Uygulamanızın çalıştığı ortamın tam içinde hata ayıklamak içindir. Yalnızca operatörler kullanabilir ve her oturum denetim kaydına yazılır.',
    sections: [
      {
        heading: 'Kabuk açma',
        steps: [
          'Servisin çalıştığından emin olun; kabuk için ayakta bir konteyner gerekir.',
          'Bu sekmeyi açın; gerçek bir terminal konteynere kendiliğinden bağlanır ve boyutu panele uyar.',
          'Oturum kapandığında terminal nedenini yazar: kabuktan çıkıldı, uzun süre işlem yapılmadı, azami süre doldu, bir operatör sonlandırdı veya çok fazla terminal açık. Yeniden bağlan yeni bir oturum açar.',
          'Her zamanki gibi çalışın; oturum, konteynerin kendi kullanıcısı ve dosya sistemiyle yürür.',
        ],
      },
      {
        heading: 'Bilmeniz gerekenler',
        bullets: [
          'Terminalde konteynerin dosya sistemini görürsünüz. Bir birimde durmayan değişiklikler sonraki dağıtımda kaybolur.',
          'docker türündeki servislerde çalışır. pm2 servisinin açılacak bir konteyneri yoktur; Compose yığınının konteynerleri ise Docker sayfasından açılır.',
          'Etkinlik sayfası oturumu kimin, ne zaman açtığını ve ne kadar sürdüğünü kaydeder; yazılan komutları kaydetmez.',
        ],
        tip: 'Aynı komutu düzenli çalıştıracaksanız her seferinde kabuk açmak yerine Ortam sekmesindeki Zamanlanmış görevler kartına ekleyin.',
      },
    ],
    related: [
      { label: 'Servis · Dosya tarayıcı', helpId: 'service.files' },
      { label: 'Denetim kaydı (Etkinlik)', helpId: 'activity' },
      { label: 'Terminal oturumları', helpId: 'terminals' },
    ],
  },

  'service.architecture': {
    title: 'Servis · Mimari',
    summary:
      "Bu servisin haritası: kodunun veya imajının nereden geldiği, alan adları, Traefik'in trafiği ona nasıl yönlendirdiği, kullandığı depolama ve veritabanları.",
    sections: [
      {
        heading: 'Haritayı kullanma',
        bullets: [
          "Okları izleyin: alan adlarından gelen trafik Traefik'ten geçip servise ulaşır. Sunucuda açtığınız bir port ise doğrudan servise gider.",
          'Depolama kutusu birincil birimin bağlandığı yolu; veritabanı kutuları, bu servise bağlı yönetilen veritabanlarını gösterir.',
          'Ayrıntıları görmek için bir kutuya tıklayın; veritabanlarında kendi sayfasına giden bir bağlantı da çıkar.',
          'Tüm servisleri bir arada görmek için Topoloji sayfasını açın.',
        ],
      },
    ],
    related: [
      { label: 'Tüm sunucunun topolojisi', helpId: 'topology' },
      { label: 'Servis · Birimler', helpId: 'service.volumes' },
      { label: 'Servis · Alan adları', helpId: 'service.network' },
    ],
  },

  'service.manifest': {
    title: 'Servis · Manifest ve Traefik',
    summary:
      "Docker'ın bu servis için gerçekte ne çalıştırdığı, doğrudan çalışan konteynerden okunur. Salt okunurdur ve yalnızca sunucu operatörleri görebilir.",
    sections: [
      {
        heading: 'Nasıl okunur?',
        bullets: [
          'Docker Compose manifesti, çalışan konteynerden üretilen bir Compose dosyasıdır; deponuzdaki .ninedeploy dosyası değildir.',
          "Traefik dinamik etiketleri, konteynerdeki Traefik etiketlerini listeler. Çoğu zaman boştur, çünkü NineDeploy yönlendirmeleri Traefik'e bir dosyayla verir. Onları Alan adları sekmesindeki Canlı yönlendirme kartında görürsünüz.",
          'Ham Docker Inspect, docker inspect komutunun tam çıktısıdır.',
        ],
      },
      {
        heading: 'Değiştirme',
        steps: [
          'Ayarları diğer sekmelerden değiştirin ya da deponuz için bir .ninedeploy dosyası hazırlamak üzere Oluşturucuda aç düğmesine basın.',
          'Yeniden dağıtın; derleme ve çalışma ayarları bir sonraki sürümde geçerli olur.',
          'Yeni konteyneri görmek için bu sekmeyi yeniden açın veya Yenile düğmesine basın.',
        ],
        tip: 'Servis, ayarlardan beklediğinizden farklı davranıyorsa buraya bakın: son dağıtımdan sonra kaydedilen bir ayar henüz çalışan konteynerde değildir.',
      },
    ],
    related: [
      { label: 'Manifest Oluşturucu', helpId: 'manifest-creator' },
      { label: 'Servis · Alan adları', helpId: 'service.network' },
    ],
  },

  'service.compose': {
    title: 'Servis · Compose dosyası',
    summary:
      'Panele yapıştırılmış bir Compose yığınının, yani servisi oluştururken girdiğiniz yığının YAML içeriği. Yalnızca bu tür yığınlarda görünür; Git deposundan gelen bir Compose servisinin dosyası depoda durur.',
    sections: [
      {
        heading: 'Yığını düzenleme',
        steps: [
          'YAML içeriğini düzenleyip Kaydet düğmesine basın; sunucu dosyayı, oluşturma sihirbazındaki ön kontrolün aynısından geçirir.',
          'Kaydet ve yeniden dağıt düğmesine basın (veya daha sonra yeniden dağıtın); çalışan konteynerler ancak sonraki dağıtımda değişir.',
          'Düzenleyicinin altında, sonraki dağıtımın geri yüklenebilir bir sürüm kaydı bırakıp bırakmayacağını okuyun. Bir bind veya adsız bağlama, sunucuda dosya olarak bulunmayan bir secret ya da config, bir izleme (watch) kuralı veya değeri olmayan bir değişken bu kaydın oluşmasını engeller. Sürümler yalnızca panelin çalıştığı sunucuda kaydedilir.',
          'Yığının sunucudaki bir dosyadan okuduğu secret veya config, kaydın içinde şifreli olarak saklanır; geri yükleme onu konteynerde servisin okuduğu yere geri koyar. Compose dosyasının yanındaki bir dosyadan okunanlar ise reddedilir: paneldeki bir yığının başka dosyası yoktur, bu yüzden dosyayı sunucudaki tam yoluyla yazın.',
        ],
        tip: 'Trafiğin yönlendirildiği Compose servisi dosyada tanımlı kalmalıdır; yoksa kaydetme reddedilir.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Servis · Manifest ve Traefik', helpId: 'service.manifest' },
    ],
  },

  'service.deploys': {
    title: 'Servis · Dağıtımlar',
    summary:
      'Dağıtım geçmişi: her derleme ve yayına alma işlemi; commit bilgisi, nasıl başlatıldığı (user, webhook, cli veya schedule), durumu ve süresiyle listelenir. Geri alma, iptal etme ve karşılaştırma burada yapılır.',
    sections: [
      {
        heading: 'Bir dağıtım nasıl ilerler?',
        bullets: [
          'kuyrukta → derleniyor → dağıtılıyor → çalışıyor (veya başarısız / iptal edildi). Daha yeni bir sürüm devraldığında eskisi “yerine yenisi geldi” olur.',
          'docker servislerinde mavi-yeşil dağıtım: yeni konteyner eskisinin yanında açılır ve trafik ona geçmeden önce sağlık kontrolünü geçmesi gerekir.',
          'Her servis iki sürümü yan yana çalıştıramaz: Compose yığını, pm2 servisi veya sunucuda port açan bir servis önce eski sürümü durdurur; kısa bir kesinti bekleyin.',
          'Derleme başarısız olursa önceki sürüm hiç etkilenmeden yayında kalır.',
          'Depodan derlenen docker servislerinin imajı kaydedilir; dağıtımı seçtiğinizde Değişmez Docker yapıtı başlığında görünür.',
        ],
      },
      {
        heading: 'Şimdi dağıtma',
        steps: [
          'Sayfanın üstündeki Dağıt düğmesine basın. Ayarlar sekmesinde yazan dal veya imaj dağıtılır.',
          'Başka bir dalı dağıtmak için önce Ayarlar sekmesinde Dal alanını değiştirip kaydedin.',
          'Derleme logunu canlı izleyin; işlem derleme ve dağıtım aşamalarını kendiliğinden geçer.',
        ],
      },
      {
        heading: 'Geri alma',
        steps: [
          'Listede eski bir sürümü bulun; başarısız ve iptal edilmiş dağıtımlara dönülemez. Klasik düzende simgeler, sürümün üzerine gelince görünür.',
          'Geri alma simgesine basın. Açılan pencere ne olacağını söyler: kayıtlı imaj varsa derlemeden yeniden çalıştırılır, yoksa eski commit bugünkü ayarlarla yeniden derlenir.',
          'Onaylayın; geri alma işlemi listeye yeni bir kayıt olarak eklenir. Birimlerdeki veriler geri alınmaz.',
        ],
      },
      {
        heading: 'Süren bir dağıtımı iptal etme',
        steps: [
          'Kuyrukta veya sürmekte olan dağıtımın iptal (X) simgesine basın.',
          'Yeni konteyner atılır, önceki sürüm yayında kalmaya devam eder. Dağıtımın son anlarında yapılan iptal geç kalmış olabilir.',
        ],
      },
      {
        heading: 'Yapılandırma farkı',
        body: [
          'Her dağıtım, servis yapılandırmasının o anki kopyasını saklar. Bitmiş bir dağıtımı seçip Önceki dağıtıma göre yapılandırma farkı başlığını açın: koddan bağımsız olarak hangi derleme ayarlarının, imajın, portun veya ortam değişkeni adlarının değiştiğini görürsünüz. Değişen değerler gösterilmez.',
        ],
      },
      {
        heading: 'Otomatik dağıtımlar',
        body: [
          "Dağıtımlar kendiliğinden başlayabilir. Ortam sekmesindeki Otomatik dağıtım kartında bir webhook oluşturun, isterseniz izlenecek yolları kalıplarla (glob) belirtin; ardından onu Git sağlayıcınıza ekleyin. Webhook varsayılan olarak servisin dalını izler (CLI ile değiştirilebilir). İzleme yolu yazmazsanız dala yapılan her push dağıtım başlatır; yazarsanız yalnızca o yollara dokunan push'lar.",
        ],
        tip: 'Dağıtım başarısız olduysa ve bir yapay zekâ sağlayıcısı ayarlıysa, Hatayı teşhis et derleme logunu okuyup olası nedeni açıklar.',
      },
    ],
    related: [
      { label: "Git kaynakları ve webhook'lar", helpId: 'sources' },
      { label: 'Servis · Ortam', helpId: 'service.environment' },
    ],
  },

  'service.ci': {
    title: 'Servis · CI',
    summary:
      'Kodunuzu yayına çıkmadan önce dener: yazdığınız betik bir CI runner\'ında, konteyner içinde çalışır. İsterseniz dağıtım, betik başarılı olana kadar bekler.',
    sections: [
      {
        heading: 'Kurulum',
        steps: [
          'Önce bir operatör Ayarlar → CI runner\'ları bölümünden bir runner kaydeder. Runner yoksa işler kuyrukta bekler.',
          'CI pipeline\'ı altında betiğin ihtiyaç duyduğu imajı seçin (örneğin node:24) ve betiği yazın. Betik, hata veren ilk komutta durur.',
          'İşin okuyabileceği servis değişkenlerinin adlarını yazın. Başkasını göremez.',
          'Pipeline\'ı kaydet düğmesine, sonra denemek için Şimdi çalıştır düğmesine basın.',
        ],
      },
      {
        heading: 'İşinize yarayacak seçenekler',
        bullets: [
          'Servis dalına yapılan her push\'ta çalıştır: işi siz bir şey yapmadan başlatır.',
          'Yalnızca CI\'dan geçeni dağıt: dağıtım, commit\'i testten geçene kadar "CI bekleniyor" durumunda kalır.',
          'Her iş bir yöneticinin onayını bekler: önce okumak istediğiniz kodlar içindir.',
          'Runner etiketleri: işi yalnızca bu etiketlerin hepsini taşıyan bir runner alır.',
        ],
        tip: 'Hata veren betik yeniden denenmez. Deneme sayısı yalnızca iş sırasında kaybolan runner içindir.',
      },
    ],
    related: [
      { label: 'Ayarlar · CI runner\'ları', helpId: 'settings.ci-runners' },
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
    ],
  },

  'service.environment': {
    title: 'Servis · Ortam',
    summary:
      "Bu servisin ortam değişkenleri; ayrıca bağlı veritabanları, otomatik dağıtım webhook'ları ve zamanlanmış görevleri. Gizli değerler şifrelenir ve bir daha gösterilmez, kasa (vault) başvuruları dağıtım sırasında çözülür.",
    sections: [
      {
        heading: 'Değişken ekleme',
        steps: [
          'Anahtarı ve değeri girin; hassas bir bilgiyse gizli değer olarak işaretleyin. .env olarak düzenle ile bütün bir dosyayı tek seferde girebilirsiniz.',
          'Kaydedin, sonra yeniden dağıtın. Konteynerler yalnızca kendi sürümlerindeki ortam değişkenlerini görür; değişiklikler sonraki dağıtımda geçerli olur.',
        ],
      },
      {
        heading: 'Gizli değerler',
        body: [
          'Gizli değerler şifreli saklanır ve yalnızca yazılabilir: kaydettikten sonra panel onları bir daha göstermez. Üzerine yazabilir veya silebilirsiniz, ama geri okuyamazsınız. Yenilemek için yerine yeni bir değer girin.',
        ],
      },
      {
        heading: 'Kasa başvuruları',
        body: [
          `Değeri yapıştırmak yerine harici bir kasaya (vault) başvurabilirsiniz: ${REF_INFISICAL} veya ${REF_DOPPLER}. Panel yalnızca başvuruyu saklar; asıl değer, dağıtım çalışırken kasa sağlayıcısından alınır (Ayarlar → Entegrasyonlar bölümünde yapılandırılır).`,
        ],
      },
      {
        heading: 'Paylaşılan ve otomatik eklenen değerler',
        bullets: [
          'Bir projenin paylaşılan değişkenleri (Projeler sayfasına bakın) o projedeki her servise ulaşır. Projelerden kartı bunları listeler; aynı adlı bir değişken serviste de varsa servisinki geçerli olur.',
          'Bağlı veritabanları kartı, yönetilen bir veritabanının bağlantı adresini DATABASE_URL gibi seçtiğiniz bir adla konteynere ekler. Bu değer değişken listesinde görünmez; kaldırmak için veritabanını ayırın.',
        ],
        tip: 'Bir ortam değişkenini değiştirdiniz ama etkisini görmüyor musunuz? Çalışan konteyner bu değişiklikten daha eskidir; yeniden dağıtın.',
      },
      {
        heading: 'Zamanlanmış görevler',
        body: [
          'Servisi belirli zamanlarda yeniden dağıtın veya konteynerinde bir komut çalıştırın. Komutları yalnızca sunucu operatörleri ekleyebilir.',
          'Kompakt düzende push ile dağıtım, zamanlanmış görevler ve önizleme değerleri, servis bunları kullanana kadar Otomasyon satırında durur.',
        ],
      },
      {
        heading: 'Önizleme dağıtımları',
        body: [
          'Kaynağı Git olan bir servisin yalnızca önizlemelere özel bir değişken kümesi de vardır. Buradaki değerler sadece servisin pull request önizlemelerine ulaşır (önizlemenin devraldığı, gizli olmayan değerlerin yerine geçer), servisin kendisine asla ulaşmaz. Önizlemeler bu servisin gizli değerlerini, projede paylaşılan gizli değerleri ve kasa başvurularını hiçbir zaman almaz; bu yüzden buraya test veya hazırlık (staging) ortamının kimlik bilgilerini girin. Önizleme, değişiklikleri sonraki dağıtımında alır.',
        ],
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Yönetilen veritabanları', helpId: 'databases' },
      { label: 'Ayarlar · Entegrasyonlar (kasa)', helpId: 'settings.integrations' },
    ],
  },

  'service.network': {
    title: 'Servis · Alan adları',
    summary:
      'Bu servisin dış dünyayla bağlantısı: alan adları, otomatik TLS, portlar, yönlendirmeler ve her alan adına özel koruma (parola, izin listesi, hız sınırı). Traefik kuralları kaydettiğiniz anda uygular. Klasik düzende bu sekmenin adı Ağ ve alan adları olur.',
    sections: [
      {
        heading: 'Alan adı ekleme',
        steps: [
          'Alan adını girip Ekle düğmesine basın; DNS kaydını servisin çalıştığı sunucuya yönlendirin (bir A/AAAA/CNAME kaydıyla; isterseniz Cloudflare kaydını sizin için NineDeploy oluşturur). URL Oluştur ise size hazır bir adres verir.',
          'Alan adı “bekliyor” görünüyorsa ekranda yazan TXT kaydını yayınlayıp Doğrula düğmesine basın. O zamana kadar trafik almaz.',
          "Ayarlar → Güvenlik bölümünde bir ACME e-postası girildiyse Let's Encrypt sertifikası otomatik alınır; girilmediyse tarayıcılar sertifika uyarısı gösterir.",
          "Adres açılmıyorsa DNS'i Kontrol Et düğmesine basın, sonra trafiğin gerçekte nereye gittiğini görmek için Canlı yönlendirme kartına bakın.",
        ],
      },
      {
        heading: 'Alan adına özel seçenekler',
        bullets: [
          'HTTPS açık veya kapalı.',
          "www'dan kök alan adına yönlendirme ve kendi yönlendirme kurallarınız.",
          'Güvenlik altında: Basic Auth ile parola koruması (her alan adının kendi kullanıcı listesi olur).',
          'Güvenlik altında: IP izin listesi.',
          'Güvenlik altında: hız sınırı.',
        ],
      },
      {
        heading: 'Port ve sağlık kontrolü',
        body: [
          'Konteynerin portu bu sekmede, Portlar başlığının altındadır; Traefik trafiği ona iletir. Sağlık kontrolü yolu servisin Ayarlar sekmesindedir ve bir sürümün trafik almaya hazır olup olmadığını belirler. Doğrudan Host Port Yayını, alan adı olmadan sunucunun kendisinde bir port açar.',
        ],
        tip: 'DNS doğrulamasını bir kez ayarlayın (Ayarlar → Güvenlik); alan adınızın altındaki her ad için tek bir joker sertifika kullanılır. Önizleme ortamları ve çok sayıda alt alan adı için kullanışlıdır.',
      },
    ],
    related: [
      { label: 'Tüm alan adları', helpId: 'domains' },
      { label: 'Traefik durum sayfası', helpId: 'traefik' },
      { label: 'Ayarlar · Entegrasyonlar (Cloudflare DNS)', helpId: 'settings.integrations' },
    ],
  },

  'service.volumes': {
    title: 'Servis · Birimler ve depolama',
    summary:
      'Adlandırılmış Docker birimlerini, konteynerde belirttiğiniz yollara bağlayın. Uygulamanızın konteynerde yazdıkları, yeniden dağıtım ve derlemelerden sonra yalnızca bir birimdeyse kalır.',
    sections: [
      {
        heading: 'Birim bağlama',
        steps: [
          'Birim bağla düğmesine basıp yeni bir birim oluşturun; operatörler hiçbir servisin kullanmadığı mevcut bir birimi de seçebilir.',
          'Konteynerde bağlanacağı tam yolu girin (örneğin /app/data); isterseniz salt okunur olarak işaretleyin.',
          'Bağla düğmesine basın; panel, birimi bağlayan yeniden dağıtımı kendisi kuyruğa alır. Ayır da yeniden dağıtır, ama birimi ve verilerini saklar.',
        ],
      },
      {
        heading: 'Neler kalıcıdır?',
        bullets: [
          'Mavi-yeşil geçişte iki konteyner de aynı birimi kullanır; eski sürümün yazdığı verileri yenisi de görür.',
          'Bağlı bir birimin dışında kalan her şey (konteyner katmanına yüklenen dosyalar, sonradan kurulan paketler) bir sonraki sürümde kaybolur.',
          'Dosyalara göz at ve Yedekler, bağlı her birimin yanındadır; ikisi de, tüm birimleri gösteren Birimler sayfası gibi, operatörler içindir.',
          'Dosyalar kartı, nginx.conf gibi küçük bir metin dosyasını konteynere salt okunur olarak bağlar.',
        ],
        tip: 'Veritabanları sayfasından yönettiğiniz veritabanlarının birimleri otomatik bağlanır; bu sekme uygulamanızın kendi verileri içindir.',
      },
    ],
    related: [
      { label: 'Birimler sayfası (tümü)', helpId: 'volumes' },
      { label: 'Yedekler', helpId: 'backups' },
      { label: 'Servis · Dosya tarayıcı', helpId: 'service.files' },
    ],
  },

  'service.files': {
    title: 'Servis · Dosya tarayıcı',
    summary:
      'Çalışan konteynerin dosya sisteminde gezinin: kabuk açmadan dosyaları görüntüleyin, düzenleyin, yükleyin, oluşturun, indirin ve silin. Sunucu operatörleri içindir.',
    sections: [
      {
        heading: 'Kullanım',
        steps: [
          'Servisin çalıştığından emin olun; tarayıcı çalışan konteynerin içinde gezinir.',
          "Bir klasöre gidin, dosya yükleyin veya bir metin dosyasını yerinde düzenleyip kaydedin. 1 MB'tan büyük dosyalar burada açılamaz.",
        ],
      },
      {
        heading: 'Hangi değişiklikler güvenli?',
        body: [
          'Bağlı bir birimin dışında yaptığınız değişiklikler yalnızca o anki konteynerde durur. Yeniden dağıtım, dosya sistemini yeni bir imajla değiştirir. Saklamak istediklerinizi önce bir birime, daha iyisi depoya kopyalayın.',
        ],
        tip: 'Yapılandırma dosyalarına veya geçici çıktılara hızlıca bakmak için idealdir. Kalıcı olması gerekenler için Birimler ve depolama sekmesini kullanın; veriler dağıtımlardan sonra da kalır.',
      },
    ],
    related: [
      { label: 'Servis · Birimler', helpId: 'service.volumes' },
      { label: 'Servis · Terminal', helpId: 'service.terminal' },
    ],
  },

  'service.framework': {
    title: 'Servis · Framework',
    summary:
      "Deponun otomatik analiz sonucu: NineDeploy'un tanıdığı dil ve framework ile bu depo için önerilen kurulum/derleme/başlatma komutları, port ve ortam değişkenleri. Hazır bir imaj çalıştıran serviste analiz edilecek bir şey yoktur.",
    sections: [
      {
        heading: 'Analiz sonucunu kullanma',
        steps: [
          'Tanınan teknolojileri gözden geçirin (örneğin Node 22 üzerinde Next.js veya bir Python servisi). Sonuç her dağıtımda yenilenir; Yeniden oku (Klasik düzende Yeniden analiz et) bunu hemen yapar.',
          'Kompakt düzen yalnızca servistekinden farklı olanları listeler. Kendi verdiğiniz değer işaretli gelmez; değiştirmek isterseniz işaretleyin. Uygula düğmesi Ayarlar sekmesindeki derleme yapılandırmasıyla aynı alanları doldurur ve işaretli değişkenleri ekler. Klasik düzende komutlar ve port için ayrı, değişkenler için ayrı düğme vardır.',
          'Sonraki sürümün bunları kullanması için yeniden dağıtın. Farklı bir davranış gerekiyorsa istediğiniz değeri Ayarlar sekmesinden değiştirin.',
        ],
      },
      {
        heading: 'Sonuç yanlışsa',
        body: [
          "Monorepo'lar ve alışılmadık klasör düzenleri otomatik analizi yanıltabilir. Temel dizini ve komutları Ayarlar sekmesinde veya bir .ninedeploy manifestinde kendiniz belirtin. Ayarlar sekmesindeki değer manifestin, manifest de otomatik analizin önüne geçer.",
        ],
      },
    ],
    related: [
      { label: 'Manifest Oluşturucu', helpId: 'manifest-creator' },
      { label: 'Servis · Ayarlar', helpId: 'service.settings' },
    ],
  },

  'service.settings': {
    title: 'Servis · Ayarlar',
    summary:
      'Servisin kendi ayarları: adı, kaynağı, etiketleri, derleme paketi ve komutları, portu ve sağlık kontrolü, yeniden başlatma politikası, CPU/bellek sınırları, ölçekleme ve daha fazlası. Kompakt düzen önce kaynağı, portu ve sağlık yolunu gösterir. Kalan her şey kapalı gruplarda durur; her grubun satırı içinde ne ayarlı olduğunu ve hangi özelliklerin açık olduğunu söyler.',
    sections: [
      {
        heading: 'Başlıca seçenekler',
        bullets: [
          'Ad — servisin panelde ve denetim kaydında görünen adı.',
          'Etiketler — servisin ait olduğu çalışma alanları, projeler ve etiketler; filtreler bunları kullanır.',
          'Derleme paketi — auto, nixpacks, dockerfile ve diğerleri; temel dizin ve kurulum/derleme/başlatma komutlarıyla birlikte.',
          "Port ve Sağlık kontrolü yolu — Traefik'in trafiği nereye ileteceği ve bir sürümün sağlıklı olup olmadığına neyin karar vereceği. Panelin çalıştığı sunucuda varsayılan kontrol, sunucu hatası olmayan her yanıtı kabul eder; HTTP hazırlığı ise 2xx veya 3xx ister.",
          "Yeniden başlatma politikası — çöken bir konteyneri Docker'ın kendiliğinden yeniden başlatıp başlatmayacağı.",
          "Kaynak sınırları — Docker'ın uyguladığı CPU ve bellek üst sınırları.",
        ],
      },
      {
        heading: 'Dışa / içe aktarma',
        body: [
          'Sayfanın üstündeki Dışa aktar, servisi bir dosya olarak indirir: yapılandırma, ortam değişkenleri, alan adları ve webhook ayarları vardır, birimlerdeki veriler yoktur. Başka bir panele almak için o panelin Panel sayfasındaki Servis içe aktar düğmesini kullanın. İkisini de yalnızca sunucu operatörleri yapabilir. Dosyada tüm gizli değerler açık metin olarak durur; güvenli bir yerde saklayın.',
        ],
        tip: 'Sınırları kaydet, Docker izin verdiği ölçüde çalışan konteynerleri hemen günceller; yeniden dağıtım gerekiyorsa bunu söyler. Sağlık kontrolü yolu gibi servis ayarları sonraki dağıtımda geçerli olur.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Servis · Tehlikeli bölge', helpId: 'service.danger' },
      { label: 'Derleme yeri ve imaj aktarımları', helpId: 'service.build-placement' },
      { label: "Bir servisi Swarm'da çalıştırma", helpId: 'service.swarm' },
    ],
  },

  'service.activity': {
    title: 'Servis · Loglar',
    summary:
      'Servisin yazdıkları ve başından geçenler: konteynerin canlı çıktısı, denetim kaydı, dışarı gönderilen loglar ve bildirilen hatalar. Klasik düzende bu sekmenin adı Etkinlik logları olur.',
    sections: [
      {
        heading: 'Logları okuma',
        bullets: [
          'Çalışma logları, çalışan konteyneri canlı izler (stdout/stderr): uygulamanızın şu anda yazdıkları. Klasik düzende sayfanın üstündeki Çalışma logları düğmesiyle açılır.',
          'Derleme ve kurulum hatalarının bulunduğu derleme logları Dağıtımlar sekmesindedir; bir dağıtım seçin.',
          'Etkinlik, bu servisle ilgili denetim olaylarını (dağıtım, durdurma, yeniden başlatma) listeler; yalnızca operatörler görür.',
          "Hatalar, bir DSN oluşturduktan sonra uygulamanızdaki Sentry SDK'sının bildirdiklerini toplar.",
        ],
      },
      {
        heading: 'Logları başka yere gönderme',
        body: [
          "Konteyner loglarını harici bir hedefe (syslog, Datadog, Vector) iletmek için bir operatör Ayarlar → Log Aktarımları bölümünde log aktarımı tanımlar. Loki'ye aktarım varsa Gönderilen loglarda ara, artık var olmayan konteynerlerin satırlarını da bulur.",
        ],
        tip: 'Derleme beklenmedik bir adımda mı başarısız oluyor? Logu, son başarılı dağıtımın derleme loguyla karşılaştırın; ayrıştıkları ilk satır çoğu zaman suçluyu gösterir.',
      },
    ],
    related: [
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Ayarlar · Log Aktarımları', helpId: 'settings.log-drains' },
      { label: 'Denetim kaydı (Etkinlik)', helpId: 'activity' },
    ],
  },

  'service.danger': {
    title: 'Servis · Tehlikeli bölge',
    summary:
      'Servisi silme işlemi; günlük düğmelerden bilerek ayrı tutulur. Geri alınamaz.',
    sections: [
      {
        heading: 'Servisi silme',
        bullets: [
          'Servisin adını yazın, sonra Servisi sil düğmesine basın. Bunun için serviste admin (yönetici) rolü gerekir.',
          "Servis, konteynerleri, alan adları, webhook'ları, ortam değişkenleri ve dağıtım geçmişi silinir.",
          'Kuyrukta bekleyen veya süren bir dağıtım silmeyi engeller; dağıtımı iptal edin veya bitmesini bekleyin.',
        ],
      },
      {
        heading: 'Silmek nelere DOKUNMAZ?',
        bullets: [
          'Birimleri silmez. Verileriniz, bir operatör Birimler sayfasından kaldırana kadar durur.',
          'Git deponuza ve kayıt deposundaki imajlara dokunmaz.',
          'DNS sağlayıcınızdaki kayıtları kaldırmaz; alan adını yeniden kullanacaksanız onları kendiniz silin.',
          'Yalnızca bağlı olan veritabanlarını silmez (onlar bağımsız servislerdir).',
        ],
        tip: 'Yapılandırma kalsın ama servis çalışmasın mı istiyorsunuz? Silmek yerine sayfanın üstündeki Durdur düğmesine basın; geçmiş ve ortam değişkenleri korunur. Bir operatör önce servisi Dışa aktar ile de saklayabilir.',
      },
    ],
    related: [
      { label: 'Servis · Ayarlar (dışa aktarma)', helpId: 'service.settings' },
      { label: 'Çalışma alanları ve erişim', helpId: 'workspaces' },
    ],
  },
};
