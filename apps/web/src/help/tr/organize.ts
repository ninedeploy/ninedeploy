import type { HelpTopic } from '../types.js';

export const ORGANIZE_TOPICS_TR: Record<string, HelpTopic> = {
  workspaces: {
    title: 'Çalışma alanları',
    summary:
      'Çalışma alanı, bir ekibi ve üzerinde çalıştığı projelerle servisleri bir arada tutar. Herkesin orada ne yapabileceğini o çalışma alanındaki rolü belirler.',
    sections: [
      {
        heading: 'Çalışma alanındaki roller',
        bullets: [
          'owner (sahip): tam yetki. Yöneticinin yapabildiği her şeyi yapar; ayrıca çalışma alanını devreder veya siler.',
          'admin (yönetici): günlük yönetim. Üyeleri, projeleri ve servisleri yönetir, veritabanı parolalarını görebilir.',
          'member (üye): servisleri çalıştırır. Dağıtım yapar, ortam değişkenlerini değiştirir, alan adı bağlar.',
          'viewer (izleyici): çalışma alanının servislerini yalnızca görüntüler.',
        ],
      },
      {
        heading: 'Birini davet etmek',
        steps: [
          'Çalışma alanını açın, Üye Davet Et düğmesine basın, e-posta adresini yazın ve bir rol seçin.',
          'Kabul bağlantısını kopyalayıp kişiye gönderin. Bir e-posta kanalı ayarlıysa bağlantı e-postayla da gider.',
          'Kişi, davet edilen adresle giriş yapıp daveti kabul eder. Hesabı yoksa önce bir hesap gerekir; bunu bir operatör Kullanıcılar sayfasında oluşturabilir.',
        ],
      },
      {
        heading: 'Operatörler',
        body: [
          'Operatör, sunucunun tamamıyla ilgilenir. Bu yetki Kullanıcılar sayfasında, yalnızca başka bir operatör tarafından verilir; çalışma alanında owner veya admin olmak kişiyi operatör YAPMAZ. Operatörler sunucu geneline ait sayfaları da görür: Birimler, Etkinlik, Doktor, Docker, Kaynaklar, Sunucular, Terminaller ve Kullanıcılar.',
        ],
        tip: 'Servisler listesinde yalnızca bir çalışma alanını görmek için üst çubuktaki çalışma alanı filtresini kullanın.',
      },
    ],
    related: [
      { label: 'Kullanıcılar (sunucu yönetimi)', helpId: 'users' },
      { label: 'Projeler', helpId: 'projects' },
      { label: 'Proje ve ortam erişimi', helpId: 'access-grants' },
    ],
  },

  projects: {
    title: 'Projeler',
    summary:
      'Projeler, birbiriyle ilgili servisleri ve veritabanlarını (ürüne, ortama veya müşteriye göre) bir araya toplar; servisleri ortak ortam değişkenleri kullanabilir.',
    sections: [
      {
        heading: 'Projeleri kullanmak',
        bullets: [
          'Bir proje oluşturun, ardından servisleri kendi Ayarlar sekmelerindeki Etiketler kartından projeye ekleyin. Bir servis birden fazla projede olabilir; bir veritabanı en fazla bir projededir.',
          'Üst çubuktaki filtreler Servisler listesini daraltır. Çalışma alanı, proje ve etiket filtrelerinin hepsi uymalıdır; aynı filtrede birden fazla seçim yaptıysanız birinin uyması yeterlidir.',
          'Projenin paylaşılan değişkenlerini, projedeki her servis kendi bir sonraki dağıtımında alır.',
          'Özel ağ, projedeki servislerin birbirine adlarıyla ulaşmasını sağlar. Her servis bu ağa bir sonraki dağıtımında katılır.',
        ],
        tip: 'Sık kullanılan bir düzen: çalışma alanı = ekip veya müşteri, proje = ürün veya aşama (staging/production), etiket = "beta" ya da "müşteriye açık" gibi serbest özellikler.',
      },
    ],
    related: [
      { label: 'Etiketler', helpId: 'labels' },
      { label: 'Çalışma alanları', helpId: 'workspaces' },
      { label: 'Servis · Ortam', helpId: 'service.environment' },
      { label: 'Proje ve ortam erişimi', helpId: 'access-grants' },
    ],
  },

  labels: {
    title: 'Etiketler',
    summary:
      'Hangi projede olursa olsun her servise verebileceğiniz renkli işaretler; örneğin "deneysel", "müşteri-x" veya "yoğun trafik". Bir etiket bir çalışma alanına aittir; operatörler sunucunun tamamı için de etiket oluşturabilir.',
    sections: [
      {
        heading: 'Etiketleri yönetmek',
        steps: [
          'Yeni etiket düğmesine basın, bir ad ve renk seçin.',
          'Etiketi servislere, her servisin Ayarlar sekmesindeki Etiketler kartından ekleyin.',
          'Servisler listesinde yalnızca bu etiketi taşıyan servisleri görmek için üst çubuktaki etiket filtresini kullanın.',
        ],
        tip: 'Bir etiketin adını veya rengini burada değiştirdiğinizde, onu taşıyan bütün servislerde de değişir; servislere tek tek dokunmanız gerekmez.',
      },
    ],
    related: [
      { label: 'Projeler', helpId: 'projects' },
      { label: 'Servis listesi', helpId: 'services' },
    ],
  },
};
