import nodemailer from "nodemailer";

/**
 * Generic SMTP email sending. Works with any provider — Gmail (with an app
 * password), SendGrid/Mailgun/Postmark's SMTP relay, Amazon SES, your own
 * mail server, etc. Point SMTP_HOST/PORT/USER/PASS at whichever you use.
 */
function getTransporter() {
  const host = process.env.SMTP_HOST;
  const port = process.env.SMTP_PORT;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !port || !user || !pass) {
    throw new Error("SMTP credentials are not set — add SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS to backend/.env");
  }
  return nodemailer.createTransport({
    host,
    port: Number(port),
    secure: Number(port) === 465, // 465 = implicit TLS, 587/25 = STARTTLS
    auth: { user, pass },
  });
}

export async function sendVerificationEmail(toEmail, token) {
  const transporter = getTransporter();
  const verifyUrl = `${process.env.FRONTEND_URL}/verify-email?token=${encodeURIComponent(token)}`;
  const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;

  await transporter.sendMail({
    from: fromAddress,
    to: toEmail,
    subject: "Verify your email — AI Calling Agent Platform",
    text: `Welcome! Please verify your email address by opening this link:\n\n${verifyUrl}\n\nThis link expires in 24 hours. If you didn't create this account, you can ignore this email.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="margin-bottom: 8px;">Verify your email</h2>
        <p style="color: #444; line-height: 1.5;">
          Welcome to AI Calling Agent Platform. Confirm your email address to activate agents and top up your wallet.
        </p>
        <p style="margin: 24px 0;">
          <a href="${verifyUrl}" style="background: #0e7c66; color: #fff; padding: 12px 20px; border-radius: 8px; text-decoration: none; font-weight: 600;">
            Verify email address
          </a>
        </p>
        <p style="color: #888; font-size: 13px;">This link expires in 24 hours. If you didn't create this account, you can ignore this email.</p>
      </div>
    `,
  });
}
