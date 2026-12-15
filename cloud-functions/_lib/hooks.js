/** Sanitize comment text for Webhook notification preview without mutating stored content. */
function formatCommentPreview(raw, maxLen = 500) {
  let text = typeof raw === 'string' ? raw : '';
  text = text
    .replace(/!\[[^\]]*\]\(\s*data:image\/[^)]+\)/gi, '[图片]')
    .replace(/<img\b[^>]*\bsrc=["']data:image\/[^"']+["'][^>]*>/gi, '[图片]')
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/gi, '[图片]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (text.length > maxLen) {
    return `${text.slice(0, maxLen)}...`;
  }
  return text;
}

export async function postSave(comment, pComment) {
  const authorEmail = process.env.AUTHOR_EMAIL;
  const siteName = process.env.SITE_NAME || '我的博客';
  const siteUrl = process.env.SITE_URL || 'https://example.com';
  const webhookUrl = String(process.env.WEBHOOK_URL || '').trim();
  const webhookToken = String(process.env.WEBHOOK_TOKEN || '').trim();
  const tokenHeader = String(process.env.WEBHOOK_TOKEN_HEADER || '').trim() || 'Authorization';
  const rawPrefix = String(process.env.WEBHOOK_TOKEN_PREFIX || '').trim();
  const tokenPrefix =
    !rawPrefix || ['none', 'false'].includes(rawPrefix.toLowerCase()) ? '' : rawPrefix;
  const bodyField = String(process.env.WEBHOOK_BODY_FIELD || '').trim() || 'message';

  if (!webhookUrl) {
    console.warn('Webhook 通知地址未配置，跳过发送');
    return;
  }

  const normalizedAuthor = typeof authorEmail === 'string' ? authorEmail.trim().toLowerCase() : '';
  const normalizedCommentMail =
    typeof comment?.mail === 'string' ? comment.mail.trim().toLowerCase() : '';
  if (normalizedAuthor && normalizedCommentMail === normalizedAuthor) {
    return;
  }

  const baseSiteUrl = siteUrl.replace(/\/+$/, '');
  const rawPath = typeof comment?.url === 'string' && comment.url ? comment.url : '/';
  const commentPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const fullUrl = `${baseSiteUrl}${commentPath}`;
  const preview = formatCommentPreview(comment?.comment);
  const nick = typeof comment?.nick === 'string' && comment.nick.trim() ? comment.nick.trim() : '匿名';
  const mail = typeof comment?.mail === 'string' && comment.mail.trim() ? comment.mail.trim() : '(未填)';
  const parentNick =
    typeof pComment?.nick === 'string' && pComment.nick.trim() ? pComment.nick.trim() : '匿名';

  let message = `💬 ${siteName} 有新评论啦\n`;
  message += `${nick} 评论道:\n`;
  message += `${preview}\n`;
  message += `邮箱: ${mail}\n`;
  message += `状态: ${comment?.status || 'approved'}\n`;
  message += `仅供评论预览，查看完整内容:\n`;
  message += fullUrl;

  if (pComment) {
    message = `💬 ${siteName} 有新回复啦\n`;
    message += `${nick} 回复 ${parentNick} 说:\n`;
    message += `${preview}\n`;
    message += `邮箱: ${mail}\n`;
    message += `状态: ${comment?.status || 'approved'}\n`;
    message += `仅供评论预览，查看完整内容:\n`;
    message += fullUrl;
  }

  const headers = {
    'Content-Type': 'application/json',
  };
  if (webhookToken) {
    headers[tokenHeader] = tokenPrefix ? `${tokenPrefix} ${webhookToken}` : webhookToken;
  }

  const payload = {
    [bodyField]: message,
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Webhook 请求失败 (${response.status}):`, errorText);
    } else {
      console.log('Webhook 通知发送成功');
    }
  } catch (error) {
    console.error('Webhook 发送异常:', error?.message || String(error));
  }
}

export async function avatarUrl(comment) {
  const mail = typeof comment?.mail === 'string' ? comment.mail.trim() : '';
  const match = /^(\d+)@qq\.com$/i.exec(mail);
  if (match) {
    return `https://q1.qlogo.cn/headimg_dl?dst_uin=${match[1]}&spec=4`;
  }
}
