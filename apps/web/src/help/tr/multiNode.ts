import type { HelpTopic } from '../types.js';

export const MULTI_NODE_TOPICS_TR: Record<string, HelpTopic> = {
  'servers.multi-node': {
    title: 'Düğümler: ajan, derleme sunucusu, Swarm',
    summary:
      "Sunucular sayfasındaki her düğümde (Kompakt düzende “Ayrıntılar” altında) ajanın neler yapabildiği, başka servisler için imaj derleyip derlemediği, swarm'da olup olmadığı ve kaç yönetilen veritabanı barındırdığı yazar.",
    sections: [
      {
        heading: 'Ajan ve özellikleri',
        bullets: [
          'Sürüm, düğümün en son bildirdiği ajan sürümüdür. “henüz kontrol edilmedi” yazıyorsa düğüm panele henüz yanıt vermemiştir.',
          'Özellik etiketleri şunlardır: HTTP/TCP readiness (hazırlık kontrolü), Log drains (log aktarımı), Nixpacks, Railpack, Private clones (özel depo klonlama), Volumes (birimler), Databases (veritabanları), Image transfer (imaj aktarımı) ve Swarm. Üstü çizili etiket, ajanın o özelliği sunmadığını gösterir; altındaki ipucu bunları adıyla sayar. Bu özellikleri kullanmak için o düğümdeki ajanı güncelleyin.',
          'Düğüm ajanları panelden ayrı güncellenir. Daha yeni bir ajan gerektiren istek, ajanı güncellemenizi isteyen bir iletiyle reddedilir ve hiçbir şey değişmez.',
        ],
      },
      {
        heading: 'Derleme sunucusu',
        steps: [
          'İşlemcisinde ve diskinde boş yer olan bir düğümde “Derleme sunucusu” anahtarını açın.',
          'Aynı anda kaç derleme yapacağını belirleyin (1 ile 8 arası).',
          'Serviste Ayarlar → Derleme yerleşimi → Derleme yeri alanını “Bir derleme sunucusu” yapın ve düğümü seçin.',
        ],
        tip: 'Bu rolü kapatmak hiçbir şeyi başka yere taşımaz: hâlâ orada derlenen servislerin sonraki dağıtımı, siz Derleme yeri ayarını değiştirene kadar başarısız olur.',
      },
      {
        heading: 'Swarm üyeliği',
        bullets: [
          'Katılıma düğüm tarafında izin verilir: düğümün sahibi, ajanın ortam değişkenlerine NINEDEPLOY_AGENT_SWARM_MANAGER=<duyurulan adres>:2377 satırını ekler ve ajanı yeniden başlatır. O zamana kadar “Katıl” reddedilir ve eklenecek satır aynen gösterilir.',
          '“Ayrıl” önce düğümü boşaltır, böylece Swarm görevleri diğer üyelere geçer. Bu birkaç dakika sürebilir.',
          "Swarm'daki bir düğüm kaldırılamaz: önce swarm'dan ayrılmasını sağlayın. Yönetilen veritabanı barındıran bir düğüm de kaldırılamaz.",
        ],
      },
    ],
    related: [
      { label: 'Sunucular', helpId: 'servers' },
      { label: 'Ayarlar · Swarm', helpId: 'settings.swarm' },
      { label: 'Derleme yerleşimi', helpId: 'service.build-placement' },
    ],
  },

  'service.build-placement': {
    title: 'Derleme yerleşimi ve imaj aktarımları',
    summary:
      'Bir docker servisinin nerede derleneceği ve imajın, servisi çalıştıran sunucuya nasıl ulaşacağı. Varsayılan ayarda servis, çalıştığı yerde derlenir.',
    sections: [
      {
        heading: 'Derleme yeri',
        bullets: [
          'Servisin çalıştığı yer: varsayılan seçenek; düğümdeki bir servis kendi düğümünde derlenir.',
          'Bu panel sunucusu: imaj panelde derlenir ve düğüme gönderilir. Git kimlik bilgileri panelden hiç çıkmaz.',
          'Bir derleme sunucusu: “Derleme sunucusu” rolü açık olan bir düğümde derlenir (Sunucular sayfası).',
        ],
      },
      {
        heading: 'İmaj nasıl taşınır?',
        body: [
          "Varsayılan olarak imaj, derlendiği sunucudan hedefe panel üzerinden şifreli olarak aktarılır ve özetiyle doğrulanır. Gönderim kayıt deposu seçerseniz (Kaynaklar'daki bir kayıt deposu ve team/app gibi bir depo yolu), derleyen sunucu imajı oraya gönderir, hedef de oradan çeker.",
        ],
        tip: 'Aktarım geçmişinde son 20 taşıma; boyutu, süresi ve varsa hatasıyla listelenir.',
      },
    ],
    related: [
      { label: 'Servis · Ayarlar', helpId: 'service.settings' },
      { label: 'Düğümler: ajan, derleme sunucusu, Swarm', helpId: 'servers.multi-node' },
    ],
  },

  'service.swarm': {
    title: "Bir servisi Swarm'da çalıştırma",
    summary:
      "“Orkestratör: Swarm” anahtarı, bir docker servisini Swarm yığını olarak çalıştırır. Servis, Traefik arkasında panel sunucusuna ve swarm'daki düğümlere yayılır.",
    sections: [
      {
        heading: "Swarm'da neler çalışabilir?",
        bullets: [
          'Bir imajdan ya da depodan gelen, belirli bir düğüme sabitlenmemiş docker servisleri.',
          'Serviste kalıcı ya da sonradan bağlanmış birim, sunucuda açılan port, Docker soketi, yönetilen veritabanı ve ek dağıtım hedefi olmamalıdır.',
          'HTTP ya da TCP hazırlık kontrolü kullanılamaz; bunun yerine komutla çalışan bir sağlık kontrolü kullanın.',
          'Panel anahtarı açmayı reddederse nedeni altında yazar. O sorunu giderin ya da düz konteynerlerle devam edin.',
        ],
      },
      {
        heading: 'Swarm görevleri',
        body: [
          "Servis Swarm'da çalışırken “Swarm görevleri” kartı kaç kopyanın çalıştığını, bunların hangi düğümde ve hangi durumda olduğunu ve son görev hatasını gösterir.",
        ],
        tip: 'Düz konteynerlere dönmek her zaman mümkündür: sonraki dağıtım önce konteyneri başlatır, sonra yığını kaldırır.',
      },
    ],
    related: [
      { label: 'Ayarlar · Swarm', helpId: 'settings.swarm' },
      { label: 'Servis · Ayarlar', helpId: 'service.settings' },
    ],
  },

  'settings.swarm': {
    title: 'Ayarlar · Swarm',
    summary:
      "Panel sunucusunda Docker Swarm'ı başlatın, Swarm dağıtımlarını açıp kapatın ve kümeyi görün. Tek yönetici panel sunucusudur; düğümler çalışan (worker) olarak katılır.",
    sections: [
      {
        heading: 'Kurulum',
        steps: [
          "Düğümlerin panel sunucusuna ulaştığı adresi girerek “Swarm'ı başlat” düğmesini kullanın ve parolanızı onaylayın.",
          '“Swarm dağıtımlarını etkinleştir” ile dağıtımları açın (parolanız yeniden sorulur).',
          'Her düğümde sahibi, NINEDEPLOY_AGENT_SWARM_MANAGER değerini burada gösterilen yönetici adresine ayarlar; ardından siz Sunucular sayfasında “Katıl” düğmesine basarsınız.',
          "Bir servisi Servis → Ayarlar → Çalışma orkestratörü altından Swarm'a geçirin.",
        ],
      },
      {
        heading: 'Güvenlik duvarı',
        bullets: [
          '2377/tcp: küme yönetimi, yönetici sunucuda.',
          '7946/tcp ve 7946/udp: düğümlerin birbirinden haberdar olması (gossip).',
          '4789/udp: overlay ağ trafiği.',
          'ESP (IP protokolü 50): şifreli overlay ağlar.',
        ],
        tip: 'Bunları yalnızca kümenin kendi sunucuları arasında açın. Swarm servisleri şifreli overlay ağlar kullanır; Docker bunları Windows sunucularda desteklemez.',
      },
    ],
    related: [
      { label: 'Düğümler: ajan, derleme sunucusu, Swarm', helpId: 'servers.multi-node' },
      { label: "Bir servisi Swarm'da çalıştırma", helpId: 'service.swarm' },
    ],
  },

  'database.on-nodes': {
    title: 'Düğümlerdeki veritabanları',
    summary:
      'Operatörler, ajanı veritabanı barındırabilen bir düğümde yönetilen veritabanı oluşturabilir. Veritabanı ömrü boyunca o düğümde kalır.',
    sections: [
      {
        heading: 'Neler çalışır?',
        bullets: [
          'Oluşturma, başlatma, durdurma, yeniden başlatma, loglar, yedekler ve yedekleme kuralları, geri yükleme, içe aktarma ve terminal.',
          'Web Studio, genel erişim ve PostgreSQL için PgBouncer. Bunlar düğümde yeni bir ajan ister.',
          'Servisler ona yalnızca aynı düğümden bağlanabilir.',
          'Düğüm rozeti veritabanının nerede çalıştığını gösterir; “erişilebilir” / “erişilemiyor” ise düğümün son yoklamasının sonucudur.',
        ],
      },
      {
        heading: 'Henüz olmayanlar',
        bullets: [
          'Saklanan bir birimi yeniden bağlama: düğümdeki bir veritabanı her zaman yeni bir birimle başlar.',
          'Veritabanını başka bir sunucuya taşıma. Bunun yerine yedeğini alın, diğer sunucuda yeni bir veritabanı oluşturun ve yedeği oraya geri yükleyin.',
        ],
      },
    ],
    related: [
      { label: 'Veritabanları', helpId: 'databases' },
      { label: 'Düğümler: ajan, derleme sunucusu, Swarm', helpId: 'servers.multi-node' },
    ],
  },

  'volumes.on-nodes': {
    title: 'Düğümlerdeki birimler',
    summary:
      'Birimler sayfasındaki sunucu seçici, bir düğümdeki yönetilen birimleri ajanı aracılığıyla listeler, oluşturur ve siler.',
    sections: [
      {
        heading: 'Sunucu seçiciyi kullanma',
        bullets: [
          '“Oluştur”, seçili sunucuda yönetilen bir birim oluşturur. Adı nd-svc- ya da nd-db- ile başlamalıdır; zaten var olan bir ad reddedilir.',
          'Düğümdeki bir birimin dosyalarına da göz atabilirsiniz; bunun için yeni bir ajan gerekir. Anlık görüntüler yalnızca panel sunucusundaki birimlerde çalışır.',
          'Dosya tarayıcı ve anlık görüntüler yalnızca panel sunucusundaki birimlerde çalışır.',
          'Ajanı, düğüm birimleri özelliğinden eski olan düğüm listede görünür ama seçilemez: ajanını güncelleyin.',
        ],
      },
    ],
    related: [
      { label: 'Birimler', helpId: 'volumes' },
      { label: 'Düğümler: ajan, derleme sunucusu, Swarm', helpId: 'servers.multi-node' },
    ],
  },

  'sources.allow-on-nodes': {
    title: 'Kimlik bilgisine düğümlerde izin verme',
    summary:
      "Kişisel erişim token'ı ya da dağıtım anahtarı, siz düğümlerde izin vermedikçe panelden çıkmaz. İzin verirseniz düğüm, çalıştırdığı her klonlama için onu şifreli olarak alır.",
    sections: [
      {
        heading: 'Açmadan önce',
        bullets: [
          'Açarken parolanız yeniden sorulur; kapatırken hiç sorulmaz.',
          'Bir düğümde root yetkisi olan herkes, orada klonlama sürerken kimlik bilgisini okuyabilir.',
          "Daha güvenli seçenekler: panel sunucusunda derleyin (Derleme yerleşimi) ya da klonlama token'ları kısa ömürlü olan bir GitHub App kullanın.",
          'Düğüm sahibi, NINEDEPLOY_AGENT_STATIC_CREDENTIALS=off ile tüm kalıcı kimlik bilgilerini reddedebilir.',
        ],
      },
    ],
    related: [
      { label: 'Kaynaklar', helpId: 'sources' },
      { label: 'Derleme yerleşimi', helpId: 'service.build-placement' },
    ],
  },
};
