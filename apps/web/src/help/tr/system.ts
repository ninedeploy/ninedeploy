import type { HelpTopic } from '../types.js';

export const SYSTEM_TOPICS_TR: Record<string, HelpTopic> = {
  activity: {
    title: 'Etkinlik (Denetim kaydı)',
    summary:
      'Panelde olan bitenin kaydı: kim, neyi, ne zaman yaptı. Servis değişiklikleri, dağıtımlar, geri almalar, ortam değişkeni düzenlemeleri, terminal oturumları, kullanıcı ve token olayları burada görünür. Yalnızca operatörler görebilir.',
    sections: [
      {
        heading: 'Kaydı okuma',
        bullets: [
          'Her satırda yapılan işlem, etkilenen öğe ve işlemi yapan yazar; en yeni kayıt en üsttedir. Ayrıntılar “İncele” düğmesindedir; Kompakt düzende kaydın kendisine basın.',
          'Terminal oturumları da burada görünür; sunucuda açılan kabuklar da buna dahildir.',
          'Listede arama yapabilir, filtreleyebilir ya da listeyi CSV veya JSON olarak dışa aktarabilirsiniz (Kompakt düzende ••• altında).',
          'Sağ üstteki nabız simgesi, bu akışın “Olaylar” adlı kısa ve canlı halini açar.',
        ],
      },
      {
        heading: 'Bir sorunu araştırma',
        steps: [
          'Sorunun yaşandığı zaman aralığını bulun ve o sıradaki işlemlere göz atın.',
          'Hangi servisin ya da veritabanının etkilendiğini kayıtlardan okuyun, sonra onun sayfasını açın.',
          'Ayarlarda neyin değiştiğini görmek için servisin Dağıtımlar sekmesinde bir dağıtımı açın ve yapılandırma farkına bakın.',
        ],
        tip: 'Kayıtlar 90 gün saklanır, sonra silinir. Daha uzun süre gerekiyorsa listeyi dışa aktarın.',
      },
    ],
    related: [
      { label: 'Servis · Etkinlik logları', helpId: 'service.activity' },
      { label: 'Kullanıcılar', helpId: 'users' },
    ],
  },

  monitoring: {
    title: 'İzleme',
    summary:
      'Sunucunun canlı CPU, bellek ve disk kullanımı ile çalışan her servisin ve veritabanının CPU ve bellek kullanımı. Uyarı kuralları sayfanın aşağısındadır.',
    sections: [
      {
        heading: 'Nelere dikkat etmeli?',
        bullets: [
          'Disk: sessizce dolar. Docker imajları ve derleme önbelleği zamanla büyür; Ayarlar → Depolama ve Temizlik bölümünden temizleyin.',
          'Bellek: sınırını aşan konteyner zorla kapatılır (OOM). Sınırı servisin Ayarlar sekmesinden ya da buradaki kartından yükseltin (listenin üstünden kart görünümünü seçin).',
          'Dağıtımdan hemen sonraki CPU artışı genellikle sorun değildir; sağlık kontrolünden ve uygulamanın açılışından kaynaklanır.',
        ],
      },
      {
        heading: 'Uyarılar',
        body: [
          'Operatörler kuralları bu sayfadaki “Uyarı kuralları” bölümünden ekler: CPU, bellek, disk, sertifika bitişi, çevrimdışı kalan sunucu, hata oranı ve yanıt süresi. Sınır yeterince uzun süre aşılınca kural uyarı gönderir, durum düzelince kendiliğinden kapanır. Mesajların gideceği kanallar (e-posta, Telegram, Slack ve diğerleri) Ayarlar → Bildirimler bölümünde ayarlanır.',
        ],
        tip: 'Sayfa önce panelin kendi sunucusunu gösterir. Başka bir sunucunun değerlerini görmek için üstteki kartına tıklayın.',
      },
    ],
    related: [
      { label: 'Panel', helpId: 'dashboard' },
      { label: 'Docker sayfası', helpId: 'docker' },
      { label: 'Ayarlar · Bildirimler', helpId: 'settings.notifications' },
    ],
  },

  doctor: {
    title: 'Doktor',
    summary:
      "Panel sunucusunun genel kontrolü: panelin bildikleriyle Docker'da gerçekten çalışanları karşılaştırır; bozuk olanı, geride kalanı ve tükenmek üzere olanı listeler. Diğer düğümlerde Docker ağlarını kontrol eder. Yalnızca operatörler kullanabilir.",
    sections: [
      {
        heading: 'Neleri arar?',
        bullets: [
          'Çalışıyor görünen ama konteyneri durmuş ya da kaybolmuş servisler ve veritabanları.',
          'Sahipsiz kalanlar: kapanmış konteynerler, birimler ve ağlar.',
          'Disk alanı: dolmaya başlayan disk, geri kazanabileceğiniz kullanılmayan imaj katmanları ve derleme önbelleği.',
          'Saatlerdir yarıda takılı kalmış dağıtımlar ve veritabanları.',
          'Kendiliğinden kapanmış belirli bir ana geri dönme (PITR) özelliği ve artık ana veritabanını takip etmeyen bir yedek (standby) veritabanı.',
          'Docker ağı tükenmek üzere olan düğüm; yeni bir servis orada başlayamaz hale gelmeden önce haber verir (düğümdeki ajan 0.24.2 ya da daha yeni olmalıdır).',
        ],
      },
      {
        heading: 'Bir bulguyu düzeltme',
        steps: [
          'Önce bozuk olanlardan (Klasik düzende “kritik”), sonra bakmaya değer olanlardan (“uyarı”) başlayın. Kalanlar bekleyebilir.',
          'Ayrıntı satırını okuyun; servisin, birimin ya da konteynerin adı orada yazar.',
          '“Düzelt” düğmesine basın. Bir şey silen düzeltmeler önce onayınızı ister. Panel güncel duruma yeniden bakar, sorun zaten ortadan kalktıysa hiçbir şey yapmaz.',
          '“Düzelt” düğmesi olmayan bulguyu sizin çözmeniz gerekir: ne yapılacağı ayrıntı satırında yazar.',
        ],
        tip: 'Bir birimi düzeltmek, içindeki verileri kalıcı olarak siler. İçinde ne olduğundan emin değilseniz önce Birimler sayfasından bakın.',
      },
      {
        heading: 'Ne zaman çalıştırmalı?',
        body: [
          'Sayfayı açınca tarama yapılır; “Yeniden bak” (Klasik düzende “Tara”) taramayı yineler. En çok sunucu yeniden başladıktan sonra, disk dolmaya başladığında ya da bir servis çalışıyor görünüp yanıt vermediğinde işe yarar.',
        ],
      },
    ],
    related: [
      { label: 'İzleme ve ölçümler', helpId: 'monitoring' },
      { label: 'Birimler', helpId: 'volumes' },
      { label: 'Docker', helpId: 'docker' },
      { label: 'Sunucular ve düğümler', helpId: 'servers' },
    ],
  },

  docker: {
    title: 'Docker',
    summary:
      "Bu sunucudaki Docker'ın kendisine bakış: çalışan konteynerler, imajlar ve son Docker olayları. Bu sayfa yalnızca gösterir, hiçbir şeyi değiştirmez. Yalnızca operatörlere açıktır ve Gelişmiş görünümde bulunur.",
    sections: [
      {
        heading: 'Burada neler var?',
        bullets: [
          'Konteynerler: çalışmakta olanlar. “İncele” (Kompakt düzende konteynerin adı), seçtiğiniz konteynerin Compose dosyasını, Traefik etiketlerini ve ham Docker bilgisini gösterir.',
          'İmajlar: toplam boyut, ne kadarının geri kazanılabileceği ve en büyük imajlar.',
          'Son bir saatteki Docker olayları; örneğin bir konteynerin başlaması ya da durması.',
        ],
      },
      {
        heading: 'Disk alanı açma',
        body: [
          'Temizlik, Ayarlar → Depolama ve Temizlik bölümünden ya da Birimler sayfasındaki “İmajları temizle” düğmesiyle yapılır. Çalışan servislere zarar vermez; silinen bir imaj gerektiğinde yeniden indirilir ya da derlenir. Bunu alışkanlık olarak değil, disk dolmaya başladığında yapın: dağıtımları hızlı kılan şey derleme önbelleğidir.',
        ],
        tip: 'Tanımadığınız bir konteyner, bir Compose servisine ait olabilir ya da geride kalmış olabilir. Geride kalanları Doktor sayfası listeler.',
      },
    ],
    related: [
      { label: 'İzleme', helpId: 'monitoring' },
      { label: 'Ağlar', helpId: 'networks' },
    ],
  },

  sources: {
    title: "Kaynaklar (Git kimlik bilgileri ve webhook'lar)",
    summary:
      "Özel Git depoları (erişim token'ları, SSH dağıtım anahtarları ve GitHub App'ler) ve özel imaj kayıt depoları için kimlik bilgileri. Yalnızca operatörler kullanabilir. Burada, her push'ta servisi dağıtan webhook'lar da anlatılır.",
    sections: [
      {
        heading: 'Git kimlik bilgisi ekleme',
        steps: [
          'Git sağlayıcınızda yalnızca okuma yetkisi olan bir token (ya da dağıtım anahtarı) oluşturun.',
          "“Yeni kaynak” düğmesine basın, türü seçin ve token'ı ya da anahtarı yapıştırın. Sonra token'ı menüsünden test edin (Klasik düzende kartından).",
          "Git'ten dağıtım yaparken onu seçin. Token kullanıyorsanız sihirbaz depolarınızı listeler.",
        ],
        tip: "Token yalnızca kendi sunucusuna gönderilir: github.com, gitlab.com, bitbucket.org ya da temel URL. Kişisel token ile GitHub Enterprise gibi başka bir sunucu kullanıyorsanız sunucuların yanında “Düzenle”ye basıp adını ekleyin.",
      },
      {
        heading: 'GitHub App (GitHub için önerilir)',
        steps: [
          "GitHub Apps altında “GitHub App oluştur” düğmesine basın (kişisel hesap ya da organizasyon) ve GitHub'da onaylayın. GitHub Enterprise Server için “Elle ekle (GHES)” düğmesini kullanın.",
          "App'i, dağıttığınız depolara kurun. Her kurulum “gh-app:<hesap>” adlı bir kaynak olur.",
          "Dağıtım yaparken bu kaynağı seçin ya da var olan bir servisi Ayarlar sekmesindeki “GitHub App’e taşı” ile bu kaynağa geçirin. Bundan sonra tek bir App webhook'u, bağlı tüm servisleri dağıtır.",
        ],
        tip: 'Her klonlama için, bir saat içinde sona eren yeni bir token alınır. Siz kapsamını genişletmedikçe bu token tek bir depoyu açar. Commit durumlarının ve PR yorumlarının her serviste kendi anahtarı vardır.',
      },
      {
        heading: "Otomatik dağıtım webhook'ları",
        steps: [
          "Servisin Ortam sekmesinde, “Otomatik dağıtım” altındaki “Yeni” düğmesine basın. İzlenecek yollar yazarsanız yalnızca o klasörlere dokunan push'lar sayılır. Webhook servisin dalını izler; başka bir dalı CLI ile seçebilirsiniz.",
          "“Payload URL'si” ile gizli değeri kopyalayın. Gizli değer yalnızca bir kez gösterilir.",
          "İkisini GitHub, GitLab ya da Gitea'da push webhook'u olarak ekleyin. Dala ve yollara uyan bir push artık dağıtım başlatır.",
        ],
      },
      {
        heading: 'PR önizlemeleri',
        body: [
          "Bir servis, her pull request için geçici bir kopya da alabilir. Bunu servisin Ayarlar sekmesinde “Geçici PR / MR önizleme dağıtımları” altından açın ve webhook'un pull request olaylarını da göndermesini sağlayın. Pull request kapanınca kopya silinir; isterseniz bunu kapatabilirsiniz.",
        ],
        tip: 'Dağıtım anahtarı tek bir depoya özeldir ve en az yetkiyi verir. Tek bir kimlik bilgisinin çok sayıda depoyu görmesi gerekiyorsa ayrıntılı yetkili (fine-grained) bir PAT daha kullanışlıdır.',
      },
    ],
    related: [
      { label: 'Servis listesi', helpId: 'services' },
      { label: 'Servis · Dağıtımlar', helpId: 'service.deploys' },
      { label: 'Kimlik bilgisine düğümlerde izin verme', helpId: 'sources.allow-on-nodes' },
    ],
  },

  servers: {
    title: 'Sunucular (uzak ajanlar)',
    summary:
      'Bu panelin servis çalıştırdığı diğer sunucular. Her birinde NineDeploy ajanı çalışır ve panel onu ağ üzerinden yönetir. Yalnızca operatörlere açıktır ve Gelişmiş görünümde bulunur.',
    sections: [
      {
        heading: 'Sunucu ekleme',
        steps: [
          "En kolayı: “Sunucu ekle” düğmesine basın ve “SSH ile Sıfır Dokunuşlu Ekleme” seçeneğini seçin. Adresi ve SSH giriş bilgilerini yazıp “Otomatik Eklemeyi Başlat” düğmesine basın. Docker'ı ve ajanı panel kurar.",
          "SSH kullanmadan: bir kayıt token'ı oluşturun, otomatik katılım komutunu diğer sunucuda çalıştırın (Kompakt düzende ikisi de Sunucu eklemenin diğer yolları altındadır) ve sunucu burada görününce “Onayla ve Bağla” düğmesine basın.",
          'Sunucu “Bağlı Düğümler” altında görünür ve dağıtım yaparken onu seçebilirsiniz.',
        ],
      },
      {
        heading: 'Bilmeniz gerekenler',
        bullets: [
          'Ajan trafiği varsayılan olarak mühürlü, yani şifreli ve kimliği doğrulanmış olarak taşınır. Eski bir ajan için bir operatör özellikle izin vermedikçe şifresiz trafik reddedilir. Yine de düğümleri yerel ağ ya da VPN üzerinden bağlamayı tercih edin.',
          'Ajan, panelle aynı programdır ama ayrı güncellenir. Güncel tutun: bazı özellikler yeni bir ajan ister.',
          'Terminal sütunu her ajanın neye izin verdiğini gösterir: konteyner kabukları ve düğüm sahibi NINEDEPLOY_AGENT_HOST_TERMINAL=off ayarlamadıysa sunucu kabuğu. “terminal yok” yazıyorsa ajan genellikle v0.15.0 sürümünden eskidir: güncelleyin.',
          "Bu sayfadan Hetzner Cloud, DigitalOcean ya da Vultr'da yeni bir sunucu da oluşturabilirsiniz.",
        ],
        tip: 'Bağlantıyı kontrol etmek için sunucunun satırındaki “test et” düğmesine basın. Başarısız olursa önce panel ile ajan arasındaki güvenlik duvarına bakın.',
      },
    ],
    related: [
      { label: 'İzleme', helpId: 'monitoring' },
      { label: 'Ayarlar · Sistem (panelin güncellenmesi)', helpId: 'settings.system' },
      { label: 'Terminal oturumları', helpId: 'terminals' },
      { label: 'Düğümler: ajan, derleme sunucusu, Swarm', helpId: 'servers.multi-node' },
    ],
  },

  users: {
    title: 'Kullanıcılar',
    summary:
      'Paneldeki tüm hesaplar. Operatörler burada hesap ekler ve siler, parola sıfırlar ve başka kimlerin operatör olacağını seçer. Bir kişinin ekipte ne yapabileceği burada değil, her çalışma alanının kendisinde ayarlanır.',
    sections: [
      {
        heading: 'Operatörler burada ne yapabilir?',
        bullets: [
          'Tüm hesapları, kaç çalışma alanında olduklarını ve operatör olup olmadıklarını görebilir.',
          'Yeni bir parola belirleyebilir (kişinin her yerdeki oturumu kapanır) ya da kişiye kendisinin göndereceği tek kullanımlık bir sıfırlama bağlantısı oluşturabilir. Kişi operatörse önce kendi parolanız istenir.',
          'Hem doğrulama uygulamasını hem kurtarma kodlarını kaybeden biri için iki adımlı doğrulamayı kapatabilir. İsteyenin gerçekten o kişi olduğundan emin olun. Bunun için kendi parolanız, iki adımlı doğrulama kullanıyorsanız kendi kodunuz da istenir.',
          "Bir hesabı silebilir. Oturumları, API token'ları ve çalışma alanı üyelikleri de silinir; sahibi olduğu çalışma alanları silen operatöre geçer.",
          '“Kullanıcı ekle” ile hesap oluşturabilir. Yeni hesap hiçbir çalışma alanında değildir: kişiyi Çalışma alanları sayfasından davet etmesi gerekir.',
        ],
      },
      {
        heading: 'Yetkiler gerçekte nasıl işler?',
        body: [
          'İki düzey vardır. Operatör, panelin ve sunucuların tamamını yönetir; bu yetki “Operatör yap” ile, parolanız sorularak verilir ve aynı yerden geri alınır. Diğer herkes yalnızca çalışma alanındaki rolünün izin verdiğini yapabilir: owner (sahip), admin (yönetici), member (üye) ya da viewer (izleyici).',
        ],
        tip: 'Birinin erişimini hemen kesmeniz mi gerekiyor? Operatörse önce bu yetkisini geri alın, sonra onu çalışma alanlarından çıkarın. Hesabı silmek hepsini tek seferde yapar.',
      },
    ],
    related: [
      { label: 'Çalışma alanları ve roller', helpId: 'workspaces' },
      { label: 'Ayarlar · Güvenlik (hesabınız)', helpId: 'settings.security' },
    ],
  },

  about: {
    title: 'Hakkında',
    summary:
      "Bu panelin sürümü, bu sürümdeki yenilikler, güncelleme olup olmadığı ve belgelere ve GitHub'daki projeye bağlantılar.",
    sections: [
      {
        heading: 'Bu sayfayı kullanma',
        bullets: [
          '“Güncellemeler” altında en son sürümü kullanıp kullanmadığınızı görün. Bir sorun bildirmeden önce buna bakın.',
          'Yenilikler bölümü, kullandığınız sürümdeki değişiklikleri listeler. Daha yeni bir sürüm çıktığında operatör onu buradaki “Güncelle ve Yeniden Başlat” düğmesiyle ya da Ayarlar → Sistem bölümünden kurabilir.',
          "“Belgeler” bağlantısı, GitHub'daki belgeleri açar.",
        ],
      },
    ],
    related: [
      { label: 'Ayarlar · Sistem (panelin güncellenmesi)', helpId: 'settings.system' },
      { label: 'NineDeploy Yardım', helpId: 'general' },
    ],
  },
};
