package ke.co.seramet.pos;

import android.net.Uri;

/**
 * Launches the same Seramet HTTPS origin as the staff web application.
 * Preserve invitation query and fragment exactly; existing web authentication
 * verifies them. Never import an arbitrary caller-provided external origin.
 */
public final class LauncherActivity extends
        com.google.androidbrowserhelper.trusted.LauncherActivity {
    @Override
    protected Uri getLaunchingUrl() {
        Uri requested = super.getLaunchingUrl();
        if (requested != null
                && "https".equalsIgnoreCase(requested.getScheme())
                && "pos.seramet.co.ke".equalsIgnoreCase(requested.getHost())
                && requested.getUserInfo() == null
                && (requested.getPort() == -1 || requested.getPort() == 443)) {
            return requested;
        }
        return Uri.parse(getString(R.string.launch_url));
    }
}
