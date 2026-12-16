// ═══════════════════════════════════════════════════════════════════════
//  Bormand Horlogerie — backend de paiement
//
//  Regle d'or : le client ne decide JAMAIS d'un montant ni d'un statut.
//  Le prix facture est lu dans Firestore, et seul le webhook Stripe signe
//  peut faire passer une commande en « payee ».
// ═══════════════════════════════════════════════════════════════════════

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const admin = require('firebase-admin');

const app = express();

// Render place l'application derriere un repartiteur de charge. Sans cette
// ligne, req.ip vaut l'adresse du proxy pour TOUT LE MONDE : les limiteurs
// comptent alors dans un seul compartiment commun et 11 requetes suffisent
// a bloquer le paiement pour l'ensemble des visiteurs.
app.set('trust proxy', 1);

// --- Firebase Admin : contourne les regles Firestore, donc reserve au serveur ---
// Sur Render : variable d'environnement FIREBASE_SERVICE_ACCOUNT = le JSON complet
// du compte de service (Console Firebase > Parametres > Comptes de service).
let db = null;
(function initFirebase() {
    const brut = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!brut) {
        console.error('FIREBASE : variable FIREBASE_SERVICE_ACCOUNT absente — paiement desactive.');
        return;
    }
    // Le JSON du compte de service contient des \n dans private_key. Colle tel
    // quel dans un panneau web, il ressort souvent casse. On accepte donc les
    // deux formes : JSON brut, ou le meme JSON encode en base64 (plus sur).
    let compte = null;
    try {
        compte = JSON.parse(brut);
    } catch (e1) {
        try {
            compte = JSON.parse(Buffer.from(brut.replace(/\s/g, ''), 'base64').toString('utf8'));
            console.log('FIREBASE : identifiants lus depuis du base64.');
        } catch (e2) {
            console.error('FIREBASE : la variable n\'est ni du JSON valide ni du base64 valide.');
            console.error('           debut recu : ' + brut.substring(0, 24).replace(/\n/g, '\\n'));
            return;
        }
    }
    if (!compte || !compte.private_key || !compte.client_email) {
        console.error('FIREBASE : JSON lu, mais private_key ou client_email manque.');
        return;
    }
    // Retours a la ligne echappes en \\n par le panneau : on les retablit.
    if (compte.private_key.indexOf('\\n') !== -1) {
        compte.private_key = compte.private_key.replace(/\\n/g, '\n');
        console.log('FIREBASE : retours a la ligne de private_key retablis.');
    }
    try {
        admin.initializeApp({ credential: admin.credential.cert(compte) });
        db = admin.firestore();
        console.log('Firebase Admin initialise — projet ' + compte.project_id);
    } catch (e) {
        console.error('FIREBASE : initialisation refusee —', e.message);
    }
})();

// Diagnostic : repond sans rien exposer de sensible.
app.get('/sante', (req, res) => res.json({
    firestore: db ? 'connecte' : 'NON CONNECTE',
    webhook: process.env.STRIPE_WEBHOOK_SECRET ? 'configure' : 'NON CONFIGURE',
    notifications: EMAILJS_PRIVATE ? 'configurees' : 'NON CONFIGUREES',
    stripe: process.env.STRIPE_SECRET_KEY
        ? (process.env.STRIPE_SECRET_KEY.startsWith('sk_test') ? 'mode TEST' : 'mode LIVE')
        : 'NON CONFIGURE'
}));

// --- Notification de vente vers contact@bormand.ch ---------------------
// Envoyee depuis le webhook : c'est le seul point qui voit l'encaissement
// reel. Depuis la page de succes, l'e-mail serait perdu des que le client
// ferme son onglet.
const EMAILJS_SERVICE = 'service_bormand';
const EMAILJS_TEMPLATE = 'template_confirmation';
const EMAILJS_PUBLIC = 'vcDgP7V2SysYhCXac';
const EMAILJS_PRIVATE = process.env.EMAILJS_PRIVATE_KEY;   // a definir sur Render

function ficheCommande(reference, commande, montantCentimes) {
    const c = commande.configuration || {};
    const L = (l, v) => v ? '  ' + (l + ' ').padEnd(18, '.') + ' ' + v + '\n' : '';
    let t = 'VENTE CONFIRMEE — ' + reference + '\n';
    t += (commande.clientName || '') + '  ·  ' + (commande.clientEmail || '') + '\n';
    t += Math.round(montantCentimes / 100) + ' CHF encaisses\n';
    t += '='.repeat(52) + '\n\n';
    if (commande.type === 'bracelet') {
        t += 'BRACELET SEUL\n' + L('Matiere', c.strapType) + L('Couleur', c.strapColor) + L('Taille', c.strapWidth || c.strapSize);
    } else {
        t += 'BOITIER\n' + L('Style', c.caseStyle) + L('Matiere', c.caseMaterial) + L('Taille', c.caseSize) + '\n';
        t += 'CADRAN\n' + L('Style', c.dialStyle || c.activeDialTab) + L('Couleur', c.dialColor) + L('Code couleur', c.carColorCode) + '\n';
        t += 'AIGUILLES\n' + L('Style', c.handStyle) + L('Couleur', c.handColor) + L('Trotteuse', c.secondHand) + L('Coul. trotteuse', c.secondHandColor) + '\n';
        t += 'BRACELET\n' + L('Type', c.strapType) + L('Couleur', c.strapColor) + L('Finition', c.strapFinish) + L('Largeur', c.strapWidth) + '\n';
        t += 'MOUVEMENT & ROTOR\n' + L('Calibre', c.movement) + L('Rotor', c.rotorStyle) + L('Coul. rotor', c.rotorColor);
    }
    if (commande.clientAddress) {
        t += '\n' + '='.repeat(52) + '\nLIVRAISON\n  ' + (commande.clientName || '') + '\n  ' + commande.clientAddress
           + '\n  ' + (commande.clientNpa || '') + ' ' + (commande.clientCity || '') + '\n  ' + (commande.clientCountry || '');
    }
    return t;
}

async function notifierVente(reference, commande, montantCentimes) {
    if (!EMAILJS_PRIVATE) {
        console.error('VENTE ' + reference + ' : EMAILJS_PRIVATE_KEY absente, notification non envoyee.');
        return;
    }
    try {
        const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: EMAILJS_SERVICE,
                template_id: EMAILJS_TEMPLATE,
                user_id: EMAILJS_PUBLIC,
                accessToken: EMAILJS_PRIVATE,
                template_params: {
                    to_email: 'contact@bormand.ch',
                    to_name: 'VENTE ' + Math.round(montantCentimes / 100) + ' CHF — ' + reference,
                    order_ref: (commande.clientName || '') + ' — ' + (commande.clientEmail || ''),
                    order_amount: ficheCommande(reference, commande, montantCentimes),
                    reply_to: commande.clientEmail || 'contact@bormand.ch'
                }
            })
        });
        if (r.ok) console.log('VENTE ' + reference + ' : notification envoyee a contact@bormand.ch');
        else console.error('VENTE ' + reference + ' : EmailJS a repondu ' + r.status + ' ' + (await r.text()).slice(0, 120));
    } catch (e) {
        // Une notification perdue ne doit jamais faire echouer le webhook :
        // la vente est deja encaissee et enregistree.
        console.error('VENTE ' + reference + ' : notification impossible —', e.message);
    }
}

const APP_ID = 'montandon-watches-prod';
const commandeRef = (reference) =>
    db.collection('artifacts').doc(APP_ID).collection('public').doc('data')
      .collection('quote_requests').doc(reference);

// ── WEBHOOK STRIPE ─────────────────────────────────────────────────────
// Monte AVANT express.json() : la verification de signature exige le corps
// brut, non analyse. C'est le seul endroit qui marque une commande payee.
app.post('/webhook-stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret || !db) return res.status(500).send('Webhook non configure.');

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
    } catch (err) {
        // Signature absente ou invalide : la requete ne vient pas de Stripe.
        console.error('Webhook : signature refusee —', err.message);
        return res.status(400).send('Signature invalide.');
    }

    if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const reference = session.client_reference_id;
        try {
            const ref = commandeRef(reference);
            const snap = await ref.get();
            if (!snap.exists) {
                console.error('Webhook : commande introuvable —', reference);
                return res.json({ received: true });
            }
            const commande = snap.data();
            const attendu = Math.round(Number(commande.priceBreakdown?.total ?? commande.totalPrice ?? 0) * 100);
            const paye = session.amount_total;

            // Le montant encaisse doit correspondre a la commande enregistree.
            if (attendu > 0 && Math.abs(attendu - paye) > 1) {
                console.error('Webhook : ECART DE MONTANT sur', reference, '— attendu', attendu, 'encaisse', paye);
                await ref.update({
                    paymentStatus: 'amount_mismatch',
                    paiementEcart: { attendu, paye, le: new Date().toISOString() }
                });
                return res.json({ received: true });
            }

            if (commande.paymentStatus === 'paid') return res.json({ received: true }); // deja traite

            const historique = Array.isArray(commande.statusHistory) ? commande.statusHistory.slice() : [];
            historique.push({ status: 'fabrication', label: 'Fabrication en cours', timestamp: new Date().toISOString() });
            await ref.update({
                status: 'fabrication',
                paymentStatus: 'paid',
                paidAt: new Date().toISOString(),
                statusUpdatedAt: new Date().toISOString(),
                stripeSessionId: session.id,
                montantEncaisse: paye,
                statusHistory: historique
            });
            console.log('Commande payee et confirmee :', reference);
            await notifierVente(reference, commande, paye);
        } catch (e) {
            console.error('Webhook : echec du traitement —', e.message);
            return res.status(500).send('Erreur interne.');
        }
    }
    res.json({ received: true });
});

// ── Le reste de l'API ──────────────────────────────────────────────────
app.use(cors({ origin: ['https://www.bormand.ch', 'https://bormand.ch'] }));
app.use(express.json({ limit: '32kb' }));

const paymentLimiter = rateLimit({
    windowMs: 60 * 1000, max: 10,
    message: { error: 'Trop de requetes. Veuillez patienter.' }
});

const MIN_AMOUNT = 1000;        // 10 CHF
const MAX_AMOUNT = 10000000;    // 100 000 CHF

app.post('/creer-session-paiement', paymentLimiter, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ error: 'Service de paiement indisponible.' });

        // Le client n'envoie QUE la reference. Le montant vient de la base,
        // jamais de la requete : c'est ce qui empeche de payer 10 CHF une
        // montre a 18 000.
        const { reference } = req.body;
        if (!reference || typeof reference !== 'string' || !/^[A-Za-z0-9-]{6,60}$/.test(reference)) {
            return res.status(400).json({ error: 'Reference invalide.' });
        }

        const snap = await commandeRef(reference).get();
        if (!snap.exists) return res.status(404).json({ error: 'Commande introuvable.' });
        const commande = snap.data();

        if (commande.paymentStatus === 'paid') {
            return res.status(409).json({ error: 'Cette commande est deja payee.' });
        }

        const amount = Math.round(Number(commande.priceBreakdown?.total ?? commande.totalPrice ?? 0) * 100);
        if (!Number.isInteger(amount) || amount < MIN_AMOUNT || amount > MAX_AMOUNT) {
            console.error('Montant hors bornes pour', reference, ':', amount);
            return res.status(400).json({ error: 'Montant de commande invalide.' });
        }

        const email = typeof commande.clientEmail === 'string' ? commande.clientEmail : '';
        const nom = typeof commande.clientName === 'string' ? commande.clientName.substring(0, 200) : '';
        const refPropre = reference.substring(0, 60);

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            customer_email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined,
            client_reference_id: refPropre,
            payment_intent_data: { metadata: { Reference_Devis: refPropre, Client: nom } },
            metadata: { Reference_Devis: refPropre, Client: nom },
            line_items: [{
                price_data: {
                    currency: 'chf',
                    unit_amount: amount,
                    product_data: { name: 'Votre creation Bormand', description: 'Ref : ' + refPropre }
                },
                quantity: 1
            }],
            mode: 'payment',
            // Plus de montant dans l'URL : il etait repris tel quel par les
            // conversions analytics, donc falsifiable avec la requete.
            success_url: 'https://www.bormand.ch/succes.html?ref=' + encodeURIComponent(refPropre),
            cancel_url: 'https://www.bormand.ch/annulation.html?ref=' + encodeURIComponent(refPropre)
        });

        res.json({ url: session.url });
    } catch (error) {
        console.error('Erreur Stripe:', error.message);
        res.status(500).json({ error: 'Erreur lors de la creation de la session de paiement.' });
    }
});

// ── E-MAILS DE SUIVI (depuis l'admin) ──────────────────────────────────
// Le navigateur n'a plus le droit d'appeler EmailJS directement : la cle
// privee ne doit jamais s'y trouver. Il demande donc au serveur, qui verifie
// que c'est bien l'admin, compose le message lui-meme a partir de la commande
// en base, et envoie. Un jeton vole ne permet donc pas d'envoyer du texte
// arbitraire : seulement l'un des deux messages prevus.
const ADMIN_EMAIL = 'bryan.montandon@gmail.com';

const suiviLimiter = rateLimit({
    windowMs: 60 * 1000, max: 30,
    message: { error: 'Trop de requetes. Veuillez patienter.' }
});

const SIGNATURE = '\n\nAvec mes salutations les meilleures,\n\n'
    + 'Bryan Montandon\n'
    + 'Bormand Horlogerie\n'
    + 'Villeneuve, canton de Vaud — Suisse\n'
    + 'contact@bormand.ch · www.bormand.ch';

// Recapitulatif de la piece, pour que le client retrouve ce qu'il a choisi
// sans avoir a rouvrir sa confirmation de commande.
function recapPiece(commande) {
    const c = commande.configuration || {};
    const l = [];
    const add = (nom, v) => { if (v) l.push('    ' + nom + ' : ' + v); };
    if (commande.type === 'bracelet') {
        add('Matière', c.strapType); add('Coloris', c.strapColor); add('Taille', c.strapWidth || c.strapSize);
    } else {
        add('Boîtier', [c.caseStyle, c.caseMaterial, c.caseSize].filter(Boolean).join(', '));
        add('Cadran', [c.dialColor, c.carColorCode ? 'code ' + c.carColorCode : null].filter(Boolean).join(', '));
        add('Aiguilles', [c.handStyle, c.handColor].filter(Boolean).join(', '));
        add('Bracelet', [c.strapType, c.strapColor, c.strapFinish].filter(Boolean).join(', '));
        add('Mouvement', c.movement);
    }
    return l.length ? '\n\n  Votre pièce :\n' + l.join('\n') + '\n' : '';
}

function messageSuivi(reference, commande, genre) {
    const prenom = String(commande.clientName || '').trim().split(' ')[0];
    const appel = prenom ? 'Bonjour ' + prenom + ',' : 'Madame, Monsieur,';
    // Un bracelet est masculin, une montre feminine : sans cet accord on ecrit
    // « votre bracelet est assemblee », ce qui ruine un courrier soigne.
    const estBracelet = commande.type === 'bracelet';
    const piece = estBracelet ? 'votre bracelet' : 'votre montre';
    const laPiece = estBracelet ? 'Votre bracelet' : 'Votre montre';
    const pronom = estBracelet ? 'Il' : 'Elle';
    const e = estBracelet ? '' : 'e';          // accord du participe passe
    const date = commande.submittedAt
        ? new Date(commande.submittedAt).toLocaleDateString('fr-CH', { day: 'numeric', month: 'long', year: 'numeric' })
        : null;
    const enregistree = date ? ', enregistré' + (estBracelet ? '' : 'e') + ' le ' + date + ',' : '';

    if (genre === 'retard') {
        return {
            objet: 'Votre commande ' + reference + ' — point sur le délai',
            corps: appel + '\n\n'
                + 'Je me permets de revenir vers vous au sujet de ' + piece + ' (référence '
                + reference + ')' + (date ? ', enregistrée le ' + date : '') + '.\n\n'
                + 'L\'assemblage de votre pièce demande davantage de temps que la durée initialement '
                + 'annoncée. Je tenais à vous en informer personnellement, plutôt que de vous laisser '
                + 'sans nouvelles.\n\n'
                + 'Chaque pièce Bormand est montée composant par composant dans notre atelier de '
                + 'Villeneuve. Lorsqu\'un élément ne répond pas à nos exigences, nous préférons le '
                + 'remplacer et différer la livraison plutôt que de transiger sur la qualité de la '
                + 'pièce que vous porterez.'
                + recapPiece(commande) + '\n'
                + 'Votre commande demeure prioritaire. Je reviendrai vers vous dès que la date '
                + 'd\'expédition sera confirmée.\n\n'
                + 'Si vous êtes tenu par une échéance particulière, je vous invite à me le signaler : '
                + 'nous ferons le nécessaire.\n\n'
                + 'Je vous remercie de votre confiance et de votre patience.'
                + SIGNATURE
        };
    }
    return {
        objet: 'Votre commande ' + reference + ' — entrée en atelier',
        corps: appel + '\n\n'
            + laPiece + ' (référence ' + reference + ')' + enregistree
            + ' vient d\'entrer en atelier.\n\n'
            + pronom + ' est désormais assemblé' + e + ' composant par composant, à la main, dans notre '
            + 'atelier de Villeneuve. Cette étape est la plus longue du processus : chaque élément est '
            + 'ajusté, contrôlé, puis monté définitivement. Elle conditionne la qualité de la pièce que '
            + 'vous recevrez.'
            + recapPiece(commande) + '\n'
            + 'Vous pouvez consulter l\'avancement de votre commande à tout moment :\n'
            + '    www.bormand.ch/suivi-commande — référence ' + reference + '\n\n'
            + 'Je reste à votre entière disposition pour toute question.'
            + SIGNATURE
    };
}

app.post('/envoyer-suivi', suiviLimiter, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ error: 'Service indisponible.' });
        if (!EMAILJS_PRIVATE) return res.status(503).json({ error: 'EMAILJS_PRIVATE_KEY absente sur le serveur.' });

        // 1. Qui demande ? Le jeton Firebase est signe par Google, non forgeable.
        const entete = req.headers.authorization || '';
        if (!entete.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentification requise.' });
        let jeton;
        try {
            jeton = await admin.auth().verifyIdToken(entete.slice(7));
        } catch (e) {
            return res.status(401).json({ error: 'Jeton invalide.' });
        }
        if (jeton.email !== ADMIN_EMAIL) return res.status(403).json({ error: 'Reserve a l\'administrateur.' });

        // 2. Quoi ? Seulement l'un des deux messages prevus.
        const { reference, genre } = req.body;
        if (genre !== 'retard' && genre !== 'fabrication') return res.status(400).json({ error: 'Type de message inconnu.' });
        if (!reference || typeof reference !== 'string' || !/^[A-Za-z0-9-]{4,60}$/.test(reference)) {
            return res.status(400).json({ error: 'Reference invalide.' });
        }

        // 3. Le destinataire vient de la base, jamais de la requete.
        const snap = await commandeRef(reference).get();
        if (!snap.exists) return res.status(404).json({ error: 'Commande introuvable.' });
        const commande = snap.data();
        const destinataire = commande.clientEmail;
        if (!destinataire) return res.status(400).json({ error: 'Cette commande n\'a pas d\'adresse e-mail.' });

        const m = messageSuivi(reference, commande, genre);
        const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: EMAILJS_SERVICE, template_id: EMAILJS_TEMPLATE,
                user_id: EMAILJS_PUBLIC, accessToken: EMAILJS_PRIVATE,
                template_params: {
                    to_email: destinataire, to_name: m.objet,
                    order_ref: reference, order_amount: m.corps,
                    reply_to: 'contact@bormand.ch'
                }
            })
        });
        if (!r.ok) {
            const detail = (await r.text()).slice(0, 200);
            console.error('Suivi ' + reference + ' : EmailJS ' + r.status + ' — ' + detail);
            return res.status(502).json({ error: 'EmailJS a refuse : ' + detail });
        }

        const histo = Array.isArray(commande.statusHistory) ? commande.statusHistory.slice() : [];
        histo.push({
            status: 'email_' + genre,
            label: genre === 'retard' ? 'Avis de retard envoye' : 'Suivi de fabrication envoye',
            timestamp: new Date().toISOString()
        });
        await commandeRef(reference).update({ statusHistory: histo, dernierSuiviEnvoye: new Date().toISOString() });

        console.log('Suivi ' + genre + ' envoye pour ' + reference + ' a ' + destinataire);
        res.json({ envoye: true, destinataire });
    } catch (e) {
        console.error('Envoi suivi:', e.message);
        res.status(500).json({ error: 'Erreur interne.' });
    }
});

// ── E-MAILS PUBLICS (newsletter, contact) ──────────────────────────────
// Ces actions viennent de visiteurs anonymes : on ne peut pas exiger de jeton.
// La protection tient a trois choses — le destinataire n'est JAMAIS libre, le
// contenu est fige cote serveur, et le debit est limite. Impossible de s'en
// servir comme relais de spam.
const publicMailLimiter = rateLimit({
    windowMs: 60 * 1000, max: 8,
    message: { error: 'Trop de requetes. Veuillez patienter.' }
});

const estEmail = (v) => typeof v === 'string' && v.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

async function envoyerViaEmailJS(params) {
    const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            service_id: EMAILJS_SERVICE, template_id: params.template || EMAILJS_TEMPLATE,
            user_id: EMAILJS_PUBLIC, accessToken: EMAILJS_PRIVATE,
            template_params: params.champs
        })
    });
    if (!r.ok) throw new Error('EmailJS ' + r.status + ' — ' + (await r.text()).slice(0, 160));
}

// Bienvenue newsletter : le destinataire doit etre reellement inscrit en base.
// Sans ce controle, l'endpoint permettrait d'arroser n'importe quelle adresse.
app.post('/envoyer-bienvenue', publicMailLimiter, async (req, res) => {
    try {
        if (!db || !EMAILJS_PRIVATE) return res.status(503).json({ error: 'Service indisponible.' });
        const email = String(req.body?.email || '').trim().toLowerCase();
        if (!estEmail(email)) return res.status(400).json({ error: 'Adresse invalide.' });

        const abo = await db.collection('artifacts').doc(APP_ID).collection('public').doc('data')
                            .collection('newsletter_subscribers').doc(email).get();
        if (!abo.exists) return res.status(404).json({ error: 'Adresse non inscrite.' });

        await envoyerViaEmailJS({
            template: 'template_newsletter',
            champs: { to_email: email, promo_code: 'WATCHNEWS10', discount: '10%', reply_to: 'contact@bormand.ch' }
        });
        res.json({ envoye: true });
    } catch (e) {
        console.error('Bienvenue:', e.message);
        res.status(502).json({ error: 'Envoi impossible.' });
    }
});

// Message de contact : le destinataire est FIGE a contact@bormand.ch.
app.post('/notifier-contact', publicMailLimiter, async (req, res) => {
    try {
        if (!EMAILJS_PRIVATE) return res.status(503).json({ error: 'Service indisponible.' });
        const { nom, email, telephone, sujet, message } = req.body || {};
        if (!estEmail(email)) return res.status(400).json({ error: 'Adresse invalide.' });
        if (typeof message !== 'string' || message.trim().length < 1 || message.length > 5000) {
            return res.status(400).json({ error: 'Message invalide.' });
        }
        const propre = (v, n) => String(v || '').replace(/[\r\n]+/g, ' ').substring(0, n);

        await envoyerViaEmailJS({
            champs: {
                to_email: 'contact@bormand.ch',
                to_name: '[' + propre(sujet, 60) + ']',
                order_ref: propre(nom, 120) + ' — ' + email + (telephone ? ' — ' + propre(telephone, 40) : ''),
                order_amount: message.substring(0, 5000),
                reply_to: email
            }
        });
        res.json({ envoye: true });
    } catch (e) {
        console.error('Contact:', e.message);
        res.status(502).json({ error: 'Envoi impossible.' });
    }
});

// ── reCAPTCHA Enterprise ───────────────────────────────────────────────
const RECAPTCHA_PROJECT_ID = 'watches-2e49f';
const RECAPTCHA_SITE_KEY = '6Lc6mDAtAAAAAD2DJ-m2O_zH-MjTQcdzQsQoF0Ma';
const RECAPTCHA_API_KEY = process.env.RECAPTCHA_API_KEY;
const SCORE_MINIMUM = 0.3;   // en dessous, Google juge la session tres probablement automatisee

const recaptchaLimiter = rateLimit({
    windowMs: 60 * 1000, max: 20,
    message: { error: 'Trop de requetes. Veuillez patienter.' }
});

app.post('/verifier-recaptcha', recaptchaLimiter, async (req, res) => {
    try {
        const { token, action } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ valid: false, error: 'Token manquant.' });
        }
        if (!RECAPTCHA_API_KEY) {
            // Sans cle, on ne peut rien affirmer. On laisse passer pour ne pas
            // bloquer de vrais clients, mais on le dit clairement dans les logs.
            console.error('reCAPTCHA : RECAPTCHA_API_KEY absente — aucune verification possible.');
            return res.json({ valid: true, score: null, note: 'non configure' });
        }

        const response = await fetch(
            `https://recaptchaenterprise.googleapis.com/v1/projects/${RECAPTCHA_PROJECT_ID}/assessments?key=${RECAPTCHA_API_KEY}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ event: { token, siteKey: RECAPTCHA_SITE_KEY, expectedAction: action || undefined } })
            }
        );
        const data = await response.json();

        if (!data.tokenProperties) {
            console.error('reCAPTCHA : reponse Google inattendue (statut ' + response.status + ')');
            return res.json({ valid: true, score: null, note: 'reponse inattendue' });
        }
        // Un jeton invalide est un refus. L'ancienne version renvoyait « valide »
        // ici, ce qui rendait toute la protection anti-robot decorative.
        if (!data.tokenProperties.valid) {
            console.warn('reCAPTCHA : jeton invalide —', data.tokenProperties.invalidReason);
            return res.json({ valid: false, score: null, reason: 'jeton_invalide' });
        }
        const score = data.riskAnalysis ? data.riskAnalysis.score : null;
        if (typeof score === 'number' && score < SCORE_MINIMUM) {
            console.warn('reCAPTCHA : score trop bas —', score, '| action:', action);
            return res.json({ valid: false, score, reason: 'score_insuffisant' });
        }
        res.json({ valid: true, score });
    } catch (error) {
        console.error('Erreur reCAPTCHA:', error.message);
        res.json({ valid: true, score: null, note: 'erreur reseau' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Serveur pret sur le port ' + PORT));
