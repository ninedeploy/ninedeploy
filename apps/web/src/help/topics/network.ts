import type { HelpTopic } from '../types.js';

export const NETWORK_TOPICS: Record<string, HelpTopic> = {
  domains: {
    title: 'Domains',
    summary:
      'Every hostname this panel routes, across all your services: which service it goes to, its HTTPS switch, the days left on its certificate and its status. You can add, edit and remove domains here too.',
    sections: [
      {
        heading: 'What this page is for',
        bullets: [
          'Answer "which service is this domain on?" without hunting through services.',
          'See how many days a certificate has left, or that it has expired.',
          "Open the menu of a row (Classic layout: Manage) for its DNS check, redirects and security rules. The same settings are on the service's Domains tab.",
        ],
      },
      {
        heading: 'Adding a domain',
        steps: [
          "Under Add domain, choose the service and enter the hostname. The service's Domains tab does the same.",
          'Point its DNS at this server. The panel can create the Cloudflare record for you once that is turned on in Settings → Integrations.',
          "With HTTPS on and a Let's Encrypt email set in Settings → Security, the certificate is issued automatically.",
        ],
        tip: '“pending” means the panel is waiting for proof that the domain is yours, and does not route it yet. Publish the TXT record shown, then press Verify in the same place.',
      },
    ],
    related: [
      { label: 'Service · Network & domains', helpId: 'service.network' },
      { label: 'Traefik status', helpId: 'traefik' },
    ],
  },

  'domain-transfer': {
    title: 'Accepting a domain',
    summary:
      'Someone is handing a domain over to you. Pick which of your services should answer on it, and accept.',
    sections: [
      {
        heading: 'Accepting it',
        steps: [
          'Check the domain name and who sent it.',
          'Choose one of your services. You need to be an admin of it.',
          "Press Accept transfer. The domain moves at once, and the sender's service stops answering on it.",
          'Set the panel sign-in and the Compose route of the domain again if it needs them; both are cleared by the move.',
        ],
      },
      {
        heading: 'If you do not want it',
        body: [
          "Do nothing: the link expires on the date shown, and the domain stays where it is. You cannot cancel it yourself; the sender, an admin of the domain's service or an operator can.",
        ],
        tip: 'The transfer is for one email address. Sign in with the account that has that address.',
      },
    ],
    related: [
      { label: 'Domains', helpId: 'domains' },
      { label: 'Service · Network & domains', helpId: 'service.network' },
    ],
  },

  traefik: {
    title: 'Traefik',
    summary:
      'Traefik is the reverse proxy on this server: every domain served here goes through it. This page shows its version and status, its certificates, its routers and its logs, and lets an operator update or restart it.',
    sections: [
      {
        heading: 'When to use this page',
        bullets: [
          'A domain answers 404: look in the Routers tab for a router with that hostname.',
          'A certificate problem: the Certificates tab lists each domain with its issuer and expiry date.',
          'The page says a newer Traefik is available: press Update there.',
        ],
      },
      {
        heading: 'Restarting Traefik',
        body: [
          'A restart cuts all domain traffic for a few seconds. You rarely need one: Traefik picks up domain and certificate changes while it runs.',
        ],
        tip: 'Do not look for a place to add routes here: domains are managed per service, and their routes are generated from them. Extra routes of your own go in the Custom config tab.',
      },
    ],
    related: [
      { label: 'Domains', helpId: 'domains' },
      { label: 'Service · Network & domains', helpId: 'service.network' },
      { label: 'Tunnels (Cloudflare)', helpId: 'tunnels' },
      { label: 'Traefik · Custom config', helpId: 'traefik.custom-config' },
      { label: 'Traefik · Uploaded certificates', helpId: 'traefik.certificates' },
      { label: 'Traffic analytics', helpId: 'traffic-analytics' },
    ],
  },

  'traefik.custom-config': {
    title: 'Traefik · Custom config',
    summary:
      'Extra Traefik routes of your own (routers, services, middlewares, TLS options), kept in custom.yml beside the generated ones. Operators only. They survive restarts and upgrades.',
    sections: [
      {
        heading: 'Rules a custom config must follow',
        bullets: [
          'Top level: http (routers, middlewares, services, serversTransports), tcp (routers, services, middlewares) and tls.options only.',
          'Every name you define starts with custom- or custom_, so it can never collide with a generated route.',
          'HTTP routers use the web / websecure entry points; TCP routers must list websecure. Priorities stay below the panel router.',
          'The only certificate resolver is letsencrypt, and it needs an ACME email.',
          'Refused: udp, tls.certificates and tls.stores (upload certificates instead), plugins, file paths (certFile, keyFile, CA files), YAML aliases and merge keys.',
          'Node proxies do not receive the custom config.',
        ],
      },
      {
        heading: 'Validate, save and revert',
        steps: [
          'Validate checks the panel rules without changing anything.',
          'Save & apply checks the rules again and test-loads the file in a throwaway Traefik. If that fails, nothing is applied. Then it writes the file and watches the live proxy.',
          'If the live Traefik rejects the file, the last good version is restored (or the file removed) and the status shows “rejected” with the error.',
        ],
        tip: 'Referencing a generated name (a router or service the panel made for a domain) works but warns: it changes or disappears when that domain does.',
      },
    ],
    related: [
      { label: 'Traefik', helpId: 'traefik' },
      { label: 'Traefik · Uploaded certificates', helpId: 'traefik.certificates' },
    ],
  },

  'traefik.certificates': {
    title: 'Traefik · Uploaded certificates',
    summary:
      "Operator-only TLS certificates you upload (a purchased wildcard, an internal CA). An SSL domain fully covered by a valid uploaded certificate is served with it instead of Let's Encrypt.",
    sections: [
      {
        heading: 'Uploading',
        bullets: [
          'Paste or pick the PEM chain (leaf first) and the unencrypted private key. RSA 2048 or larger, ECDSA P-256/P-384 or Ed25519.',
          'Hostnames come from the certificate SAN list; a wildcard matches one label (*.example.com covers app.example.com, not a.b.example.com).',
          'The private key is stored encrypted and is never shown again, by the panel or the API.',
        ],
      },
      {
        heading: 'Coverage and expiry',
        bullets: [
          "A www pair needs both names covered; otherwise the domain keeps Let's Encrypt.",
          "Expired certificates stop matching and their domains fall back to Let's Encrypt. Uploaded certificates are not renewed: replace them before they expire.",
          "Deleting a certificate sends its domains back to Let's Encrypt.",
        ],
        tip: 'Public database access in TLS-terminate mode also uses an uploaded certificate covering its hostname.',
      },
    ],
    related: [
      { label: 'Traefik', helpId: 'traefik' },
      { label: 'Domains', helpId: 'domains' },
    ],
  },

  networks: {
    title: 'Networks',
    summary:
      'The Docker networks on this server, with the containers on each one. The ones the panel made for services and databases are kept apart (Classic layout: marked “managed”). Operators only. In the compact layout, open this page in Advanced view from Topology → Docker networks.',
    sections: [
      {
        heading: 'How the panel uses networks',
        bullets: [
          'Each Docker service has a network of its own, shared with the databases attached to it. Traefik joins it to bring in visitors.',
          'So two services cannot reach each other this way by default. To let them, put them in one project, edit the project and turn on Private network; each service joins at its next deploy.',
          'New network and Attach are for containers you run yourself, outside the panel.',
          "You cannot delete a network the panel made, or attach and detach the containers the panel runs. The Doctor offers to remove a managed network that nothing uses any more.",
        ],
        tip: 'Open as few ports on the server as you can: traffic inside a Docker network never needs one.',
      },
    ],
    related: [
      { label: 'Topology', helpId: 'topology' },
      { label: 'Docker page', helpId: 'docker' },
    ],
  },

  tunnels: {
    title: 'Tunnels (Cloudflare)',
    summary:
      'Run Cloudflare Tunnel connectors (cloudflared): they put your services on the internet through Cloudflare, with no inbound port open on this server. Useful behind NAT or a strict firewall.',
    sections: [
      {
        heading: 'Setting up a tunnel',
        steps: [
          'In Cloudflare Zero Trust, create a cloudflared tunnel and copy its connector token. The guide on this page shows each step.',
          'Here, press New tunnel, enter a name, paste the token and press Start tunnel.',
          'In Cloudflare, add a Published application route for your hostname, pointing to the Traefik address the guide shows. Then add the same hostname to the service in NineDeploy.',
        ],
      },
      {
        heading: 'Good to know',
        bullets: [
          'No port forwarding is needed — outbound-only connection to Cloudflare\'s edge.',
          'Visitors get their certificate from Cloudflare, so keep HTTPS off for that domain in NineDeploy.',
          'Deleting a tunnel here only removes the connector from this server. Delete the tunnel and its DNS records in Cloudflare yourself.',
        ],
        tip: 'If the page does not open, check three things: the tunnel is running here, Cloudflare shows it as Healthy, and the hostname is exactly the same on both sides.',
      },
    ],
    related: [
      { label: 'Domains', helpId: 'domains' },
      { label: 'Traefik', helpId: 'traefik' },
    ],
  },

  topology: {
    title: 'Topology',
    summary:
      'A map of your setup: which address reaches which service, and which databases the services use.',
    sections: [
      {
        heading: 'Using it',
        bullets: [
          'Click an item to light up everything it is connected to and to see its details, its volumes and its networks. Services and databases also have a button that opens their page.',
          'Lines show what is connected to what, with a moving light where both ends run. You can also pick a service in the list at the top.',
          'On a phone or a tablet the map is a list. The Classic layout draws Traefik, volumes and networks as items of their own, in layers you can choose.',
          'The detailed map of one service is on its Architecture tab, under More.',
        ],
        tip: 'Before you delete a database or volume, find it here first: the services connected to it are the ones that would break.',
      },
    ],
    related: [
      { label: 'Service · Architecture', helpId: 'service.architecture' },
      { label: 'Networks', helpId: 'networks' },
    ],
  },
};
