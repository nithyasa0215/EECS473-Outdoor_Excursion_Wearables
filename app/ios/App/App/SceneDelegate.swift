import UIKit
import Capacitor
import UserNotifications
import CoreLocation

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = ExcursionBridge()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

final class ExcursionBridge: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(ExcursionAlerts())
        bridge?.registerPluginInstance(ExcursionCompass())
    }
}

@objc(ExcursionAlerts)
final class ExcursionAlerts: CAPPlugin, CAPBridgedPlugin, UNUserNotificationCenterDelegate {
    let identifier = "ExcursionAlerts"
    let jsName = "ExcursionAlerts"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "enable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notify", returnType: CAPPluginReturnPromise)
    ]

    override func load() {
        UNUserNotificationCenter.current().delegate = self
    }

    @objc func enable(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, error in
            if let error { call.reject(error.localizedDescription); return }
            call.resolve(["granted": granted])
        }
    }

    @objc func notify(_ call: CAPPluginCall) {
        guard let title = call.getString("title"), let body = call.getString("body") else {
            call.reject("Missing alert text")
            return
        }
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else {
                call.reject("Enable phone alerts in Settings.")
                return
            }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)) { error in
                if let error { call.reject(error.localizedDescription); return }
                call.resolve()
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }
}

@objc(ExcursionCompass)
final class ExcursionCompass: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    let identifier = "ExcursionCompass"
    let jsName = "ExcursionCompass"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise)
    ]

    private lazy var manager = CLLocationManager()
    private var active = false

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard CLLocationManager.headingAvailable() else {
                call.reject("This device has no compass. Use Excursion on an iPhone for the live arrow.")
                return
            }
            if !self.active {
                self.active = true
                self.manager.headingFilter = 2
                self.manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
                self.manager.delegate = self
                UIDevice.current.beginGeneratingDeviceOrientationNotifications()
                NotificationCenter.default.addObserver(self, selector: #selector(self.updateOrientation),
                    name: UIDevice.orientationDidChangeNotification, object: nil)
                self.updateOrientation()
            }
            self.updateAuthorization()
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.active {
                self.active = false
                self.manager.stopUpdatingHeading()
                self.manager.stopUpdatingLocation()
                NotificationCenter.default.removeObserver(self, name: UIDevice.orientationDidChangeNotification, object: nil)
                UIDevice.current.endGeneratingDeviceOrientationNotifications()
            }
            call.resolve()
        }
    }

    @objc private func updateOrientation() {
        switch UIDevice.current.orientation {
        case .portrait: manager.headingOrientation = .portrait
        case .portraitUpsideDown: manager.headingOrientation = .portraitUpsideDown
        case .landscapeLeft: manager.headingOrientation = .landscapeLeft
        case .landscapeRight: manager.headingOrientation = .landscapeRight
        default: break
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if active { updateAuthorization() }
    }

    private func updateAuthorization() {
        switch manager.authorizationStatus {
        case .notDetermined:
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse, .authorizedAlways:
            manager.startUpdatingLocation()
            manager.startUpdatingHeading()
        default:
            manager.stopUpdatingHeading()
            manager.stopUpdatingLocation()
            notifyListeners("heading", data: ["status": "Allow Location While Using the App in iPhone Settings to enable true north."])
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateHeading heading: CLHeading) {
        guard active else { return }
        if heading.headingAccuracy < 0 || heading.headingAccuracy > 35 || heading.trueHeading < 0 {
            notifyListeners("heading", data: ["status": "Waiting for an accurate true-north heading."])
            return
        }
        notifyListeners("heading", data: ["degrees": heading.trueHeading])
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if active { notifyListeners("heading", data: ["status": "Waiting for iPhone location to calculate true north."]) }
    }

    func locationManagerShouldDisplayHeadingCalibration(_ manager: CLLocationManager) -> Bool {
        active
    }
}
