package site.dentrust.driver;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    String url = request != null && request.getUrl() != null ? request.getUrl().toString() : "";
                    if (handleExternalMapOrIntent(url)) return true;
                    return super.shouldOverrideUrlLoading(view, request);
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    if (handleExternalMapOrIntent(url)) return true;
                    return super.shouldOverrideUrlLoading(view, url);
                }

                private boolean handleExternalMapOrIntent(String url) {
                    if (url == null || url.isEmpty()) return false;
                    try {
                        if (url.startsWith("intent://")) {
                            Intent intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                            if (intent != null) {
                                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                try {
                                    startActivity(intent);
                                    return true;
                                } catch (Exception e) {
                                    String fallback = intent.getStringExtra("browser_fallback_url");
                                    if (fallback != null && !fallback.isEmpty()) {
                                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(fallback)));
                                        return true;
                                    }
                                }
                            }
                            return true;
                        }
                        if (url.startsWith("geo:") || url.startsWith("google.navigation:") ||
                            url.contains("google.com/maps") || url.contains("maps.google.com") || url.contains("maps.app.goo.gl")) {
                            Intent mapsIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                            mapsIntent.setPackage("com.google.android.apps.maps");
                            mapsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            try {
                                startActivity(mapsIntent);
                                return true;
                            } catch (Exception e) {
                                Intent generic = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                                generic.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(generic);
                                return true;
                            }
                        }
                        if (url.startsWith("tel:") || url.startsWith("whatsapp:") || url.contains("wa.me/")) {
                            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                            return true;
                        }
                    } catch (Exception ignored) {}
                    return false;
                }
            });
        }
    }
}
