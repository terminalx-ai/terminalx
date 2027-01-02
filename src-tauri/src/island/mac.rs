//! The island on macOS: a borderless panel over the top edge of the display, drawn with Core Animation.
//!
//! Every movement is handed to the system's render server and runs there, so a busy app cannot make it stutter. While
//! nothing is said the panel is off screen and there is no timer, no layer and no work. What it shows and when is
//! decided in `state`, where it stands in `layout` and `shape`; this file only draws them and reports the pointer.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::time::Instant;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObjectProtocol};
use objc2::{define_class, msg_send, sel, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAccessibility, NSAttributedStringNSExtendedStringDrawing, NSBackingStoreType, NSBezelStyle, NSBorderType, NSButton, NSColor, NSEvent, NSEventModifierFlags, NSFont, NSFontAttributeName, NSFontWeightMedium, NSFontWeightRegular,
    NSFontWeightSemibold, NSForegroundColorAttributeName, NSImage, NSImageScaling, NSImageView, NSLineBreakMode, NSPanel, NSScreen, NSScrollElasticity, NSScrollView, NSScrollerKnobStyle, NSScrollerStyle, NSStringDrawingOptions, NSTextAlignment, NSTextField, NSTrackingArea, NSTrackingAreaOptions, NSView, NSWindowCollectionBehavior, NSWindowOrderingMode, NSWindowStyleMask,
    NSWorkspace,
};
use objc2_core_foundation::{CGAffineTransform, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{CGColor, CGMutablePath};
use objc2_foundation::{NSArray, NSAttributedString, NSData, NSDictionary, NSMutableAttributedString, NSMutableDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString, NSValue};
use objc2_quartz_core::{
    kCACornerCurveContinuous, kCAFillModeBackwards, kCAGradientLayerRadial, kCALineCapRound, kCALineJoinRound, kCAMediaTimingFunctionEaseInEaseOut, kCAMediaTimingFunctionEaseOut, CABasicAnimation,
    CACurrentMediaTime, CAFrameRateRange, CAGradientLayer, CAKeyframeAnimation, CALayer, CAMediaTiming, CAMediaTimingFunction, CAShapeLayer, CASpringAnimation, CATransaction,
};

use super::layout::{self, Font, Ink, Item, Kind, Look, Measure, Panel, Rect};
use super::model::{Action, List, Tone, View};
use super::shape::{self, Edge, Shape, Spring, WINDOW};
use super::state::{clamp_selected, decode_key, handle_key, Clock, Effect, Guard, KeyOutcome, Machine, Shown};

/// Above the menu bar (24) and its extras, below what the system puts over everything.
const LEVEL: isize = 27;
/// The body reaches this far above the display, so only its lower corners are seen.
const ABOVE: f64 = 48.0;
const FADE_OUT: f64 = 0.075;
const FADE_IN: f64 = 0.28;

type Report = Box<dyn Fn(Action)>;

fn rgb(tone: Tone) -> (f64, f64, f64) {
    // The app's own colours for a state in the dark (`tokens.css`, Den): the island is black in either appearance.
    match tone {
        Tone::Working => (125.0 / 255.0, 176.0 / 255.0, 1.0),
        Tone::Waiting => (1.0, 184.0 / 255.0, 77.0 / 255.0),
        Tone::Done => (98.0 / 255.0, 217.0 / 255.0, 145.0 / 255.0),
        Tone::Failed => (1.0, 122.0 / 255.0, 122.0 / 255.0),
    }
}

fn colour((r, g, b): (f64, f64, f64), alpha: f64) -> Retained<NSColor> {
    NSColor::colorWithSRGBRed_green_blue_alpha(r, g, b, alpha)
}

fn white(alpha: f64) -> Retained<NSColor> {
    colour((1.0, 1.0, 1.0), alpha)
}

fn ink(ink: Ink) -> Retained<NSColor> {
    match ink {
        Ink::Strong => white(1.0),
        Ink::Muted => white(0.70),
        Ink::Tone(tone) => colour(rgb(tone), 1.0),
    }
}

fn font(font: Font) -> Retained<NSFont> {
    // SAFETY: AppKit's own weights, constant for the life of the process.
    let (regular, medium, semibold) = unsafe { (NSFontWeightRegular, NSFontWeightMedium, NSFontWeightSemibold) };
    match font {
        Font::Word => NSFont::systemFontOfSize_weight(12.0, semibold),
        Font::Title => NSFont::systemFontOfSize_weight(15.0, semibold),
        Font::Name => NSFont::systemFontOfSize_weight(14.0, medium),
        Font::Small => NSFont::systemFontOfSize_weight(12.5, regular),
        Font::Code => NSFont::monospacedSystemFontOfSize_weight(12.5, regular),
    }
}

fn styled(text: &str, face: &NSFont, tint: &NSColor) -> Retained<NSAttributedString> {
    let keys: [&NSString; 2] = unsafe { [NSFontAttributeName, NSForegroundColorAttributeName] };
    let values: [&AnyObject; 2] = [face.as_ref(), tint.as_ref()];
    let attributes: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_slices(&keys, &values);
    // SAFETY: the keys take a font and a colour, which is what they are given.
    unsafe { NSAttributedString::new_with_attributes(&NSString::from_str(text), &attributes) }
}

fn styled_with_hint(label: &str, hint: &str, face: &NSFont, tint: &NSColor, hint_tint: &NSColor) -> Retained<NSAttributedString> {
    let out = NSMutableAttributedString::new();
    out.appendAttributedString(&styled(label, face, tint));
    let hint_font = NSFont::monospacedDigitSystemFontOfSize_weight(11.5, unsafe { NSFontWeightMedium });
    out.appendAttributedString(&styled(&format!("  {hint}"), &hint_font, hint_tint));
    Retained::into_super(out)
}

fn keycap_view(mtm: MainThreadMarker, frame: NSRect, text: &str) -> Retained<NSView> {
    let view = Sheet::new(mtm);
    view.setFrame(frame);
    view.setWantsLayer(true);
    view.setAccessibilityElement(false);
    if let Some(layer) = view.layer() {
        layer.setBackgroundColor(Some(&white(0.09).CGColor()));
        layer.setBorderColor(Some(&white(0.15).CGColor()));
        layer.setBorderWidth(0.5);
        layer.setCornerRadius(5.5);
        layer.setCornerCurve(unsafe { kCACornerCurveContinuous });
    }
    let label = NSTextField::labelWithString(&NSString::from_str(text), mtm);
    label.setSelectable(false);
    label.setAlignment(NSTextAlignment::Center);
    label.setFont(Some(&NSFont::monospacedDigitSystemFontOfSize_weight(11.0, unsafe { NSFontWeightSemibold })));
    label.setTextColor(Some(&white(0.72)));
    label.setFrame(NSRect::new(NSPoint::new(0.0, (frame.size.height - 14.0) / 2.0), NSSize::new(frame.size.width, 14.0)));
    label.setAccessibilityElement(false);
    view.addSubview(&label);
    Retained::into_super(view)
}

struct Ruler;

impl Ruler {
    fn size(text: &str, face: Font, width: f64) -> NSSize {
        let text = styled(text, &font(face), &white(1.0));
        let options = NSStringDrawingOptions::UsesLineFragmentOrigin | NSStringDrawingOptions::UsesFontLeading;
        // A label insets its text by two points on each side.
        text.boundingRectWithSize_options_context(NSSize::new((width - 4.0).max(1.0), f64::MAX), options, None).size
    }
}

impl Measure for Ruler {
    fn height(&self, text: &str, face: Font, width: f64) -> f64 {
        Ruler::size(text, face, width).height.ceil() + 1.0
    }

    fn width(&self, text: &str, face: Font) -> f64 {
        Ruler::size(text, face, f64::MAX).width.ceil() + 4.0
    }
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

fn cg(frame: Rect) -> NSRect {
    NSRect::new(NSPoint::new(frame.x, frame.y), NSSize::new(frame.w, frame.h))
}

/// Set a layer's values without the slow fades Core Animation adds by itself.
fn at_once(change: impl FnOnce()) {
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    change();
    CATransaction::commit();
}

fn ease(name: &objc2_quartz_core::CAMediaTimingFunctionName) -> Retained<CAMediaTimingFunction> {
    CAMediaTimingFunction::functionWithName(name)
}

/// The opacity a layer has on screen now, in the middle of a change or not.
fn seen_opacity(layer: &CALayer) -> f32 {
    // SAFETY: only read, on the main thread, and let go of at once.
    unsafe { layer.presentationLayer() }.map_or_else(|| layer.opacity(), |shown| shown.opacity())
}

fn fade(layer: &CALayer, to: f32, seconds: f64, delay: f64) {
    let from = seen_opacity(layer);
    layer.setOpacity(to);
    let animation = CABasicAnimation::animationWithKeyPath(Some(&NSString::from_str("opacity")));
    // SAFETY: opacity takes numbers.
    unsafe {
        animation.setFromValue(Some(&NSNumber::new_f32(from)));
        animation.setToValue(Some(&NSNumber::new_f32(to)));
    }
    animation.setDuration(seconds);
    animation.setBeginTime(layer.convertTime_fromLayer(CACurrentMediaTime(), None) + delay);
    animation.setFillMode(unsafe { kCAFillModeBackwards });
    animation.setTimingFunction(Some(&ease(unsafe { kCAMediaTimingFunctionEaseOut })));
    layer.addAnimation_forKey(&animation, Some(&NSString::from_str("fade")));
}

/// Move one value of a layer on the island's spring, from where it is seen now.
fn move_on(layer: &CALayer, key: &str, from: &AnyObject, to: &AnyObject, spring: Spring, delay: f64) {
    let path = NSString::from_str(key);
    let animation = CASpringAnimation::animationWithKeyPath(Some(&path));
    animation.setMass(1.0);
    animation.setStiffness(spring.stiffness());
    animation.setDamping(spring.friction());
    // SAFETY: each caller gives the kind of value its key takes.
    unsafe {
        animation.setFromValue(Some(from));
        animation.setToValue(Some(to));
    }
    animation.setDuration(animation.settlingDuration());
    animation.setBeginTime(layer.convertTime_fromLayer(CACurrentMediaTime(), None) + delay);
    animation.setFillMode(unsafe { kCAFillModeBackwards });
    animation.setPreferredFrameRateRange(CAFrameRateRange { minimum: 60.0, maximum: 120.0, preferred: 120.0 });
    layer.addAnimation_forKey(&animation, Some(&path));
}

fn dot_layers(size: f64, tone: Tone) -> Vec<Retained<CALayer>> {
    // Four dots in a plus, as in `StatusPinwheel`: up, right, down, left on a sixteen point square.
    [(8.0, 2.8), (13.2, 8.0), (8.0, 13.2), (2.8, 8.0)]
        .iter()
        .map(|(x, y)| {
            let dot = CALayer::new();
            let scale = size / 16.0;
            dot.setBounds(CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(3.8 * scale, 3.8 * scale)));
            dot.setPosition(CGPoint::new(x * scale, y * scale));
            dot.setCornerRadius(1.9 * scale);
            dot.setBackgroundColor(Some(&colour(rgb(tone), 1.0).CGColor()));
            dot
        })
        .collect()
}

/// The steady wave of a working mark. Its frame rate is kept low, so the display can rest between two steps of it.
fn wave(dots: &[Retained<CALayer>]) {
    for (arm, dot) in dots.iter().enumerate() {
        let animation = CAKeyframeAnimation::animationWithKeyPath(Some(&NSString::from_str("opacity")));
        let values: Vec<Retained<NSNumber>> = [0.18, 1.0, 0.18].iter().map(|value| NSNumber::new_f64(*value)).collect();
        let times: Vec<Retained<NSNumber>> = [0.0, 0.35, 1.0].iter().map(|value| NSNumber::new_f64(*value)).collect();
        // SAFETY: opacity takes numbers, and there is one time for each value.
        unsafe { animation.setValues(Some(Retained::cast_unchecked::<NSArray>(NSArray::from_retained_slice(&values)).as_ref())) };
        animation.setKeyTimes(Some(&NSArray::from_retained_slice(&times)));
        let smooth = ease(unsafe { kCAMediaTimingFunctionEaseInEaseOut });
        animation.setTimingFunctions(Some(&NSArray::from_retained_slice(&[smooth.clone(), smooth])));
        animation.setDuration(1.8);
        animation.setRepeatCount(f32::INFINITY);
        // Begun in the past, so all four are already in step.
        animation.setBeginTime(dot.convertTime_fromLayer(CACurrentMediaTime(), None) - 1.8 + arm as f64 * 0.45);
        animation.setPreferredFrameRateRange(CAFrameRateRange { minimum: 8.0, maximum: 24.0, preferred: 15.0 });
        dot.addAnimation_forKey(&animation, Some(&NSString::from_str("wave")));
    }
}

/// One quick pass as a state arrives; then the dots hold still.
fn arrive(dots: &[Retained<CALayer>]) {
    for (arm, dot) in dots.iter().enumerate() {
        dot.removeAnimationForKey(&NSString::from_str("wave"));
        let animation = CABasicAnimation::animationWithKeyPath(Some(&NSString::from_str("opacity")));
        // SAFETY: opacity takes numbers.
        unsafe { animation.setFromValue(Some(&NSNumber::new_f64(0.18))) };
        animation.setDuration(0.5);
        animation.setBeginTime(dot.convertTime_fromLayer(CACurrentMediaTime(), None) + arm as f64 * 0.12);
        animation.setFillMode(unsafe { kCAFillModeBackwards });
        dot.addAnimation_forKey(&animation, Some(&NSString::from_str("arrive")));
    }
}

fn line_layer(points: &[(f64, f64)], width: f64, tint: &NSColor) -> Retained<CAShapeLayer> {
    let path = CGMutablePath::new();
    for (index, (x, y)) in points.iter().enumerate() {
        // SAFETY: no transform is given, and the path is alive.
        unsafe {
            if index == 0 {
                CGMutablePath::move_to_point(Some(&path), std::ptr::null(), *x, *y);
            } else {
                CGMutablePath::add_line_to_point(Some(&path), std::ptr::null(), *x, *y);
            }
        }
    }
    let line = CAShapeLayer::new();
    line.setPath(Some(&path));
    line.setLineWidth(width);
    line.setStrokeColor(Some(&tint.CGColor()));
    line.setFillColor(None);
    line.setLineCap(unsafe { kCALineCapRound });
    line.setLineJoin(unsafe { kCALineJoinRound });
    line
}

/// The curve between the display's edge and the island's side, ten points square, hanging from its top corner.
fn shoulder_layer(left: bool) -> Retained<CAShapeLayer> {
    let (outer, inner) = if left { (-10.0, 0.0) } else { (10.0, 0.0) };
    let curve = inner + (outer - inner) * 0.4477;
    let path = CGMutablePath::new();
    // SAFETY: no transform is given, and the path is alive.
    unsafe {
        CGMutablePath::move_to_point(Some(&path), std::ptr::null(), inner, 0.0);
        CGMutablePath::add_line_to_point(Some(&path), std::ptr::null(), outer, 0.0);
        CGMutablePath::add_curve_to_point(Some(&path), std::ptr::null(), curve, 0.0, inner, 4.477, inner, 10.0);
    }
    CGMutablePath::close_subpath(Some(&path));
    let layer = CAShapeLayer::new();
    layer.setPath(Some(&path));
    layer.setFillColor(Some(&NSColor::blackColor().CGColor()));
    layer
}

struct Layers {
    root: Retained<CALayer>,
    shade: Retained<CALayer>,
    glow: Retained<CAGradientLayer>,
    body: Retained<CALayer>,
    shoulders: [Retained<CAShapeLayer>; 2],
    mark: Retained<CALayer>,
    dots: Vec<Retained<CALayer>>,
    tick: Retained<CAShapeLayer>,
}

impl Layers {
    fn new() -> Layers {
        let root = CALayer::new();
        root.setGeometryFlipped(true);
        let shade = CALayer::new();
        shade.setShadowOpacity(0.36);
        shade.setShadowRadius(16.0);
        shade.setShadowOffset(CGSize::new(0.0, 7.0));
        shade.setOpacity(0.0);
        let glow = CAGradientLayer::new();
        glow.setType(unsafe { kCAGradientLayerRadial });
        glow.setStartPoint(CGPoint::new(0.5, 0.5));
        glow.setEndPoint(CGPoint::new(1.0, 1.0));
        glow.setOpacity(0.0);
        let body = CALayer::new();
        body.setBackgroundColor(Some(&NSColor::blackColor().CGColor()));
        body.setAnchorPoint(CGPoint::new(0.5, 0.0));
        body.setCornerCurve(unsafe { kCACornerCurveContinuous });
        let shoulders = [shoulder_layer(true), shoulder_layer(false)];
        let mark = CALayer::new();
        mark.setBounds(CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(16.0, 16.0)));
        mark.setOpacity(0.0);
        let dots = dot_layers(16.0, Tone::Working);
        for dot in &dots {
            mark.addSublayer(dot);
        }
        let tick = line_layer(&[(3.4, 8.6), (6.4, 11.6), (12.6, 4.6)], 1.9, &colour(rgb(Tone::Done), 1.0));
        tick.setStrokeEnd(0.0);
        mark.addSublayer(&tick);
        root.addSublayer(&shade);
        root.addSublayer(&glow);
        root.addSublayer(&body);
        for shoulder in &shoulders {
            root.addSublayer(shoulder);
        }
        root.addSublayer(&mark);
        Layers { root, shade, glow, body, shoulders, mark, dots, tick }
    }

    /// The numbers of a shape, on the layers. The body hangs from above the display so its upper corners are not seen.
    fn set(&self, shape: &Shape) {
        let middle = WINDOW.0 / 2.0;
        self.body.setPosition(CGPoint::new(middle, -ABOVE));
        self.body.setBounds(CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(shape.width, shape.height + ABOVE)));
        self.body.setCornerRadius(shape.corner);
        for (shoulder, side) in self.shoulders.iter().zip([-1.0, 1.0]) {
            shoulder.setPosition(CGPoint::new(middle + side * (shape.width / 2.0 - 0.25), 0.0));
            let scale = shape.shoulder / 10.0;
            shoulder.setAffineTransform(CGAffineTransform { a: scale, b: 0.0, c: 0.0, d: scale, tx: 0.0, ty: 0.0 });
        }
        self.mark.setPosition(CGPoint::new(middle + shape.mark_x, shape.middle_y));
    }

    fn animate(&self, from: &Seen, spring: Spring, delay: f64) {
        // SAFETY: plain numbers, copied into the value.
        let size = |size: CGSize| unsafe { NSValue::valueWithSize(NSSize::new(size.width, size.height)) };
        let point = |point: CGPoint| unsafe { NSValue::valueWithPoint(NSPoint::new(point.x, point.y)) };
        let number = |value: f64| NSNumber::new_f64(value);
        move_on(&self.body, "bounds.size", &size(from.size), &size(self.body.bounds().size), spring, delay);
        move_on(&self.body, "cornerRadius", &number(from.corner), &number(self.body.cornerRadius()), spring, delay);
        for (shoulder, (at, scale)) in self.shoulders.iter().zip(from.shoulders) {
            move_on(shoulder, "position", &point(at), &point(shoulder.position()), spring, delay);
            move_on(shoulder, "transform.scale", &number(scale), &number(shoulder.affineTransform().a), spring, delay);
        }
        move_on(&self.mark, "position", &point(from.mark), &point(self.mark.position()), spring, delay);
    }

    fn seen(&self) -> Seen {
        fn now<R>(layer: &CALayer, read: impl Fn(&CALayer) -> R) -> R {
            // SAFETY: only read, on the main thread, and let go of at once.
            unsafe { layer.presentationLayer() }.map_or_else(|| read(layer), |shown| read(&shown))
        }
        Seen {
            size: now(&self.body, |layer| layer.bounds().size),
            corner: now(&self.body, |layer| layer.cornerRadius()),
            shoulders: [&self.shoulders[0], &self.shoulders[1]].map(|shoulder| now(shoulder, |layer| (layer.position(), layer.affineTransform().a))),
            mark: now(&self.mark, |layer| layer.position()),
        }
    }

    fn tone(&self, tone: Tone, moves: bool) {
        let tint = colour(rgb(tone), 1.0);
        for dot in &self.dots {
            dot.setBackgroundColor(Some(&tint.CGColor()));
        }
        let done = tone == Tone::Done;
        for dot in &self.dots {
            dot.setHidden(done);
        }
        let drawn = self.tick.strokeEnd() > 0.5;
        self.tick.setStrokeEnd(if done { 1.0 } else { 0.0 });
        self.tick.setOpacity(if done { 1.0 } else { 0.0 });
        if !moves {
            for dot in &self.dots {
                dot.removeAllAnimations();
            }
            return;
        }
        match tone {
            Tone::Working => wave(&self.dots),
            Tone::Done if !drawn => {
                let animation = CABasicAnimation::animationWithKeyPath(Some(&NSString::from_str("strokeEnd")));
                // SAFETY: strokeEnd takes numbers.
                unsafe { animation.setFromValue(Some(&NSNumber::new_f64(0.0))) };
                animation.setDuration(0.34);
                animation.setTimingFunction(Some(&ease(unsafe { kCAMediaTimingFunctionEaseOut })));
                self.tick.addAnimation_forKey(&animation, Some(&NSString::from_str("draw")));
            }
            Tone::Done => {}
            Tone::Waiting | Tone::Failed => arrive(&self.dots),
        }
    }

    /// The light under an open card, and its shadow: both drawn once at their final size, and only faded.
    fn light(&self, shape: &Shape, tone: Option<Tone>, strength: f32, moves: bool) {
        let middle = WINDOW.0 / 2.0;
        let open = tone.is_some();
        if open {
            let frame = CGRect::new(CGPoint::new(middle - shape.width / 2.0, 0.0), CGSize::new(shape.width, shape.height));
            // SAFETY: no transform is given.
            let path = unsafe { objc2_core_graphics::CGPath::with_rounded_rect(frame, shape.corner, shape.corner, std::ptr::null()) };
            self.shade.setShadowPath(Some(&path));
        }
        let shade = if open { 1.0 } else { 0.0 };
        if moves { fade(&self.shade, shade, if open { 0.26 } else { 0.12 }, 0.0) } else { self.shade.setOpacity(shade) }
        if let Some(tone) = tone {
            let stops = [0.95, 0.42, 0.0].map(|alpha| colour(rgb(tone), alpha).CGColor());
            let stops: Vec<&AnyObject> = stops.iter().map(|stop| -> &AnyObject { let stop: &CGColor = stop; stop.as_ref() }).collect();
            // SAFETY: a gradient's colours are Core Graphics colours, which are objects to an array.
            unsafe { self.glow.setColors(Some(&NSArray::from_slice(&stops))) };
            self.glow.setFrame(CGRect::new(CGPoint::new(middle - shape.width * 0.56, shape.height - 78.0), CGSize::new(shape.width * 1.12, 150.0)));
        }
        let rest = if open { strength * 0.6 } else { 0.0 };
        if moves && open {
            let animation = CAKeyframeAnimation::animationWithKeyPath(Some(&NSString::from_str("opacity")));
            let values: Vec<Retained<NSNumber>> = [seen_opacity(&self.glow), strength * 0.95, rest].iter().map(|value| NSNumber::new_f32(*value)).collect();
            // SAFETY: opacity takes numbers.
            unsafe { animation.setValues(Some(Retained::cast_unchecked::<NSArray>(NSArray::from_retained_slice(&values)).as_ref())) };
            animation.setDuration(1.1);
            self.glow.setOpacity(rest);
            self.glow.addAnimation_forKey(&animation, Some(&NSString::from_str("fade")));
        } else if moves {
            fade(&self.glow, rest, 0.14, 0.0);
        } else {
            self.glow.setOpacity(rest);
        }
    }
}

/// What is on screen now, to begin the next movement from: any change can be interrupted by another.
struct Seen {
    size: CGSize,
    corner: f64,
    shoulders: [(CGPoint, f64); 2],
    mark: CGPoint,
}

struct PressIvars {
    id: String,
    /// The card it was drawn for, or none on the list. Held down while another card comes, it still means this one.
    card: Option<String>,
    look: Look,
    off: bool,
    selected: bool,
}

define_class!(
    /// A button of the island: it takes the first press although another app is in front.
    #[unsafe(super(NSButton))]
    #[thread_kind = MainThreadOnly]
    #[name = "TerminalXIslandButton"]
    #[ivars = PressIvars]
    struct Press;

    impl Press {
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> Bool {
            Bool::YES
        }

        #[unsafe(method(mouseEntered:))]
        fn entered(&self, _event: &NSEvent) {
            self.paint(true);
        }

        #[unsafe(method(mouseExited:))]
        fn exited(&self, _event: &NSEvent) {
            self.paint(self.ivars().selected);
        }
    }

    unsafe impl NSObjectProtocol for Press {}
);

impl Press {
    fn paint(&self, pointed: bool) {
        let ground = match (self.ivars().look, pointed && !self.ivars().off) {
            (Look::Solid, false) => white(1.0),
            (Look::Solid, true) => white(0.90),
            (Look::Filled | Look::Choice, false) => white(0.11),
            (Look::Filled | Look::Choice, true) => white(0.17),
            (Look::Plain | Look::Row | Look::Fold | Look::Open, false) => white(0.0),
            (Look::Plain | Look::Row | Look::Fold | Look::Open, true) => white(0.11),
        };
        if let Some(layer) = self.layer() {
            layer.setBackgroundColor(Some(&ground.CGColor()));
        }
    }
}

struct SurfaceIvars {
    machine: RefCell<Machine>,
    layers: Layers,
    /// Everything on the open card or list; replaced as a whole when either changes.
    panel: RefCell<Option<Retained<NSView>>>,
    drawn: RefCell<Option<Panel>>,
    number: Retained<NSTextField>,
    icons: RefCell<HashMap<String, Retained<NSImage>>>,
    edge: Cell<Edge>,
    shape: Cell<Shape>,
    guard: RefCell<Guard>,
    tracking: RefCell<Option<Retained<NSTrackingArea>>>,
    /// What the mark was last told to be: it goes on with its movement while that stays the same.
    marked: Cell<Option<Tone>>,
    /// The row currently highlighted via keyboard arrow keys.
    selected: Cell<Option<usize>>,
    report: Report,
}

define_class!(
    /// The view over the drawing: it holds the text and the buttons, and hears the pointer.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "TerminalXIslandSurface"]
    #[ivars = SurfaceIvars]
    struct Surface;

    impl Surface {
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> Bool {
            Bool::YES
        }

        /// Only the island takes a press, and on it only the buttons of the panel that is open. Everything else on
        /// the window belongs to what is behind it.
        #[unsafe(method(hitTest:))]
        fn hit_test(&self, point: NSPoint) -> *mut NSView {
            let point = self.convertPoint_fromView(point, unsafe { self.superview() }.as_deref());
            let shape = self.ivars().shape.get();
            if !shape.holds(point.x - WINDOW.0 / 2.0, point.y) {
                return std::ptr::null_mut();
            }
            if let Some(panel) = &*self.ivars().panel.borrow() {
                let inside = panel.convertPoint_fromView(point, Some(self));
                for view in panel.subviews().iter() {
                    let frame = view.frame();
                    let hit = inside.x >= frame.origin.x && inside.x < frame.origin.x + frame.size.width && inside.y >= frame.origin.y && inside.y < frame.origin.y + frame.size.height;
                    if !hit {
                        continue;
                    }
                    if view.downcast_ref::<Press>().is_some_and(|press| !press.ivars().off) {
                        return Retained::as_ptr(&view).cast_mut();
                    }
                    if let Some(scroll) = view.downcast_ref::<NSScrollView>() {
                        // Let the user grab the vertical scrollbar only when visibly shown;
                        // AppKit overlay scrollers fade via alphaValue rather than isHidden.
                        if let Some(scroller) = scroll.verticalScroller() {
                            if !scroller.isHidden() && scroller.alphaValue() > 0.05 {
                                let in_scroll = scroll.convertPoint_fromView(point, Some(self));
                                let sf = scroller.frame();
                                if in_scroll.x >= sf.origin.x && in_scroll.x < sf.origin.x + sf.size.width && in_scroll.y >= sf.origin.y && in_scroll.y < sf.origin.y + sf.size.height {
                                    return Retained::as_ptr(&scroller).cast_mut().cast();
                                }
                            }
                        }
                        if let Some(doc) = scroll.documentView() {
                            let in_doc = doc.convertPoint_fromView(point, Some(self));
                            for row_view in doc.subviews().iter() {
                                let rf = row_view.frame();
                                let row_hit = in_doc.x >= rf.origin.x && in_doc.x < rf.origin.x + rf.size.width && in_doc.y >= rf.origin.y && in_doc.y < rf.origin.y + rf.size.height;
                                if row_hit && row_view.downcast_ref::<Press>().is_some_and(|press| !press.ivars().off) {
                                    return Retained::as_ptr(&row_view).cast_mut();
                                }
                            }
                        }
                        return Retained::as_ptr(&view).cast_mut();
                    }
                }
            }
            let this: &NSView = self;
            std::ptr::from_ref(this).cast_mut()
        }

        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> Bool {
            Bool::YES
        }

        #[unsafe(method(mouseEntered:))]
        fn entered(&self, _event: &NSEvent) {
            self.run(|machine| machine.pointer_in());
        }

        #[unsafe(method(mouseExited:))]
        fn exited(&self, _event: &NSEvent) {
            self.run(|machine| machine.pointer_out());
        }

        #[unsafe(method(islandDwell:))]
        fn dwell(&self, _sender: Option<&AnyObject>) {
            self.run(|machine| machine.rang(Clock::Dwell));
        }

        #[unsafe(method(islandLeave:))]
        fn leave(&self, _sender: Option<&AnyObject>) {
            self.run(|machine| machine.rang(Clock::Leave));
        }

        #[unsafe(method(islandCard:))]
        fn card_time(&self, _sender: Option<&AnyObject>) {
            // It may have opened under a pointer that has not moved since, which nobody was told of: it then stays, and
            // its time begins again as the pointer leaves.
            self.run(|machine| machine.rang(Clock::Card));
        }

        #[unsafe(method(islandGone:))]
        fn gone(&self, _sender: Option<&AnyObject>) {
            if self.ivars().machine.borrow().shown == Shown::Rest {
                if let Some(window) = self.window() {
                    window.orderOut(None);
                }
                self.ivars().marked.set(None);
                self.ivars().layers.mark.removeAllAnimations();
                for dot in &self.ivars().layers.dots {
                    dot.removeAllAnimations();
                }
            }
        }

        #[unsafe(method(islandPress:))]
        fn pressed(&self, sender: &Press) {
            if !self.ivars().guard.borrow().takes_press(Instant::now()) {
                return;
            }
            if self.ivars().machine.borrow().card_shown() != sender.ivars().card.as_deref() {
                return;
            }
            let id = sender.ivars().id.clone();
            if id == "fold" {
                self.run(|machine| machine.fold());
                return;
            }
            let card = sender.ivars().card.clone();
            if card.is_none() {
                // The list has done its work once something on it was opened.
                self.run(|machine| machine.fold());
            } else {
                self.run(|machine| machine.resign_keyboard());
                self.release_key();
            }
            (self.ivars().report)(Action { card, action: id });
        }

        /// A display came, went or changed its size.
        #[unsafe(method(islandScreens:))]
        fn screens(&self, _note: Option<&AnyObject>) {
            self.place();
            let shown = self.ivars().machine.borrow().shown;
            self.show(shown, false);
        }

        /// The keyboard-opened panel lost focus because the reader clicked outside it.
        #[unsafe(method(islandResignKey:))]
        fn resign_key(&self, _note: Option<&AnyObject>) {
            if let Some(window) = self.window() {
                if let Some(panel) = window.downcast_ref::<Window>() {
                    panel.ivars().takes_key.set(false);
                }
            }
            self.ivars().selected.set(None);
            self.run(|machine| machine.resign_keyboard());
        }
    }

    unsafe impl NSObjectProtocol for Surface {}
);

impl Surface {
    fn new(mtm: MainThreadMarker, report: Report) -> Retained<Surface> {
        let edge = Edge { notch_width: 0.0, bar_height: 24.0 };
        let number = NSTextField::labelWithString(&NSString::from_str(""), mtm);
        number.setAlignment(NSTextAlignment::Center);
        let this = Surface::alloc(mtm).set_ivars(SurfaceIvars {
            machine: RefCell::default(),
            layers: Layers::new(),
            panel: RefCell::default(),
            drawn: RefCell::default(),
            number,
            icons: RefCell::default(),
            edge: Cell::new(edge),
            shape: Cell::new(Shape::of(Shown::Rest, edge, (0.0, 0.0))),
            guard: RefCell::default(),
            tracking: RefCell::default(),
            marked: Cell::new(None),
            selected: Cell::new(None),
            report,
        });
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WINDOW.0, WINDOW.1));
        // SAFETY: NSView's designated initialiser.
        let this: Retained<Surface> = unsafe { msg_send![super(this), initWithFrame: frame] };
        this.setWantsLayer(true);
        this.addSubview(&this.ivars().number);
        this
    }

    fn moves(&self) -> bool {
        !NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
    }

    /// The display to hang from: the one with a notch, else the one with the menu bar.
    fn place(&self) {
        let Some(window) = self.window() else { return };
        let screens = NSScreen::screens(self.mtm());
        let Some(screen) = screens.iter().find(|screen| screen.safeAreaInsets().top > 0.0).or_else(|| screens.firstObject()) else { return };
        let frame = screen.frame();
        let top = frame.origin.y + frame.size.height;
        let inset = screen.safeAreaInsets().top;
        let notch_width = if inset > 0.0 {
            (frame.size.width - screen.auxiliaryTopLeftArea().size.width - screen.auxiliaryTopRightArea().size.width).max(0.0)
        } else {
            0.0
        };
        let visible = screen.visibleFrame();
        let bar = top - (visible.origin.y + visible.size.height);
        // A hidden menu bar leaves no height to read: it is then as high as it would be.
        let bar_height = if inset > 0.0 { inset } else if bar > 0.0 { bar } else { 24.0 };
        self.ivars().edge.set(Edge { notch_width, bar_height });
        let x = (frame.origin.x + (frame.size.width - WINDOW.0) / 2.0).round();
        window.setFrame_display(NSRect::new(NSPoint::new(x, top - WINDOW.1), NSSize::new(WINDOW.0, WINDOW.1)), false);
        let scale = screen.backingScaleFactor();
        let layers = &self.ivars().layers;
        at_once(|| {
            layers.tick.setContentsScale(scale);
            for shoulder in &layers.shoulders {
                shoulder.setContentsScale(scale);
            }
        });
    }

    fn run(&self, step: impl FnOnce(&mut Machine) -> Vec<Effect>) {
        let inside = self.pointer_is_in(&self.ivars().shape.get());
        // The machine is let go of before anything is drawn or reported: either may lead back here.
        let effects = {
            let mut machine = self.ivars().machine.borrow_mut();
            machine.sees_pointer(inside);
            step(&mut machine)
        };
        for effect in effects {
            match effect {
                Effect::Show(shown) => self.show(shown, true),
                Effect::Start(clock, after) => self.start(clock, after),
                Effect::Stop(clock) => self.stop(clock),
                Effect::Left(card) => (self.ivars().report)(Action { card: Some(card), action: "left".into() }),
                Effect::Folded(card) => (self.ivars().report)(Action { card: Some(card), action: "fold".into() }),
            }
        }
    }

    fn selector(clock: Clock) -> objc2::runtime::Sel {
        match clock {
            Clock::Dwell => sel!(islandDwell:),
            Clock::Leave => sel!(islandLeave:),
            Clock::Card => sel!(islandCard:),
        }
    }

    fn start(&self, clock: Clock, after: u32) {
        self.stop(clock);
        self.later(Surface::selector(clock), after as f64 / 1000.0);
    }

    fn later(&self, selector: objc2::runtime::Sel, seconds: f64) {
        // SAFETY: each selector is a method of this class that takes one object.
        unsafe { let _: () = msg_send![self, performSelector: selector, withObject: None::<&AnyObject>, afterDelay: seconds]; }
    }

    fn stop(&self, clock: Clock) {
        self.forget(Surface::selector(clock));
    }

    fn forget(&self, selector: objc2::runtime::Sel) {
        // SAFETY: as in `later`.
        unsafe { let _: () = msg_send![objc2::class!(NSObject), cancelPreviousPerformRequestsWithTarget: self, selector: selector, object: None::<&AnyObject>]; }
    }

    fn show(&self, shown: Shown, may_move: bool) {
        let ivars = self.ivars();
        let moves = may_move && self.moves();
        let edge = ivars.edge.get();
        let (panel, tone, mark, count) = {
            let machine = ivars.machine.borrow();
            let view = &machine.view;
            if shown != Shown::List {
                ivars.selected.set(None);
            }
            match shown {
                Shown::Card => (view.card.as_ref().map(|card| layout::card(card, edge.head(), edge.notch_width, &Ruler)), view.card.as_ref().map(|card| card.tone), view.card.as_ref().map(|card| card.tone), 0),
                Shown::List => {
                    let empty = List { word: "Island".into(), tone: Tone::Working, note: None, rows: Vec::new() };
                    let target = view.list.as_ref().unwrap_or(&empty);
                    let selected = clamp_selected(ivars.selected.get(), target.rows.len());
                    ivars.selected.set(selected);
                    (Some(layout::list(target, now(), edge.head(), edge.notch_width, selected, &Ruler)), Some(target.tone), Some(target.tone), 0)
                }
                Shown::Rest => (None, None, None, 0),
                Shown::Folded | Shown::Swell => (None, None, view.mark, view.count),
            }
        };
        if !ivars.machine.borrow().is_keyboard() {
            self.release_key();
        }
        let to = Shape::of(shown, edge, panel.as_ref().map_or((0.0, 0.0), |panel| (panel.width, panel.height)));
        let from = ivars.shape.replace(to);
        let Some(window) = self.window() else { return };
        self.forget(sel!(islandGone:));
        if shown != Shown::Rest && !window.isVisible() {
            window.orderFrontRegardless();
        }

        let had_panel = ivars.panel.borrow().is_some();
        let swells = matches!(shown, Shown::Swell) || (!had_panel && panel.is_none() && to.area() < from.area());
        let spring = shape::spring(&from, &to, swells);
        let delay = if had_panel && to.area() < from.area() { shape::CLOSE_DELAY } else { 0.0 };
        let layers = &ivars.layers;
        let seen = layers.seen();
        // A card that takes another's place is new even where it looks the same: what was pressed was the other one.
        let is_new = ivars.guard.borrow_mut().shows(ivars.machine.borrow().card_shown(), Instant::now());
        let same_panel = !is_new && *ivars.drawn.borrow() == panel;
        let was_marked = layers.mark.opacity() > 0.5;
        at_once(|| {
            layers.set(&to);
            if moves && from != to {
                layers.animate(&seen, spring, delay);
            } else if from != to {
                for layer in [&*layers.body, &*layers.mark, &**layers.shoulders[0], &**layers.shoulders[1]] {
                    layer.removeAllAnimations();
                }
            }
            if let Some(mark) = mark.filter(|mark| ivars.marked.get() != Some(*mark)) {
                layers.tone(mark, moves);
                ivars.marked.set(Some(mark));
            }
            let marked = if mark.is_some() { 1.0 } else { 0.0 };
            if moves && was_marked != mark.is_some() { fade(&layers.mark, marked, 0.14, 0.0) } else { layers.mark.setOpacity(marked) }
            if !same_panel || from != to {
                let strength = if shown == Shown::List { 0.35 } else { 1.0 };
                layers.light(&to, tone, strength, moves);
            }
        });
        self.number(count, mark, &to, moves);
        if !same_panel {
            self.fill(panel, &from, &to, spring, moves, !had_panel, is_new);
            if may_move && !moves {
                // Reduce Motion keeps the change and drops the movement.
                if let Some(layer) = ivars.panel.borrow().as_ref().and_then(|panel| panel.layer()) {
                    layer.setOpacity(0.0);
                    fade(&layer, 1.0, 0.12, 0.0);
                }
            }
        }
        self.track(&to);
        if shown == Shown::Rest {
            // Out of the way once the last movement has been seen.
            self.later(sel!(islandGone:), if moves { 0.5 } else { 0.0 });
        }
    }

    fn number(&self, count: u32, mark: Option<Tone>, shape: &Shape, moves: bool) {
        let number = &self.ivars().number;
        let text = if count > 0 { count.to_string() } else { String::new() };
        let tint = if mark == Some(Tone::Working) { white(0.86) } else { ink(Ink::Tone(mark.unwrap_or_default())) };
        number.setAttributedStringValue(&styled(&text, &NSFont::monospacedDigitSystemFontOfSize_weight(12.5, unsafe { NSFontWeightSemibold }), &tint));
        number.setAlignment(NSTextAlignment::Center);
        number.setFrame(cg(Rect { x: WINDOW.0 / 2.0 + shape.count_x - 20.0, y: shape.middle_y - 8.0, w: 40.0, h: 16.0 }));
        if let Some(layer) = number.layer() {
            let to = if text.is_empty() { 0.0 } else { 1.0 };
            if moves && layer.opacity() != to {
                fade(&layer, to, if to > 0.0 { 0.16 } else { 0.07 }, if to > 0.0 { 0.09 } else { 0.0 });
            } else {
                layer.setOpacity(to);
            }
        }
    }

    /// Put the open card's or list's content on the island, and take away what was there.
    #[allow(clippy::too_many_arguments)]
    fn fill(&self, content: Option<Panel>, from: &Shape, to: &Shape, spring: Spring, moves: bool, opens: bool, is_new: bool) {
        let ivars = self.ivars();
        // The same card, only busy or answered: it is redrawn where it stands.
        let in_place = match (&*ivars.drawn.borrow(), &content) {
            (Some(old), Some(new)) => {
                !is_new
                    && old.items.len() == new.items.len()
                    && old.items.iter().zip(&new.items).all(|(old, new)| old.frame == new.frame)
                    && old.scroll.as_ref().map(|s| s.frame) == new.scroll.as_ref().map(|s| s.frame)
            }
            _ => false,
        };
        let mut previous_scroll_y: Option<f64> = None;
        if let Some(old) = ivars.panel.take() {
            for view in old.subviews().iter() {
                if let Some(scroll) = view.downcast_ref::<NSScrollView>() {
                    previous_scroll_y = Some(scroll.contentView().bounds().origin.y);
                    break;
                }
            }
            let after = match old.layer().filter(|_| moves && !in_place) {
                Some(layer) => {
                    fade(&layer, 0.0, FADE_OUT, 0.0);
                    FADE_OUT
                }
                None => {
                    old.setHidden(true);
                    0.0
                }
            };
            // Never at once: this may be the answer to a press on a button of that very panel, which is still in use.
            // SAFETY: a view takes this message with no argument, and is kept until it has.
            unsafe { let _: () = msg_send![&*old, performSelector: sel!(removeFromSuperview), withObject: None::<&AnyObject>, afterDelay: after]; }
        }
        let Some(content) = content else {
            ivars.drawn.replace(None);
            return;
        };
        let mtm = self.mtm();
        let panel = Sheet::new(mtm);
        panel.setFrame(cg(Rect { x: (WINDOW.0 - content.width) / 2.0, y: 0.0, w: content.width, h: content.height }));
        panel.setWantsLayer(true);
        let mut fade_targets: Vec<(Retained<NSView>, f64)> = Vec::with_capacity(content.items.len() + 1);
        for item in &content.items {
            let view = self.piece(item);
            panel.addSubview(&view);
            fade_targets.push((view, item.frame.bottom()));
        }
        let mut scroll_view_created: Option<Retained<NSScrollView>> = None;
        if let Some(area) = &content.scroll {
            let scroll = NSScrollView::initWithFrame(NSScrollView::alloc(mtm), cg(area.frame));
            scroll.setDrawsBackground(false);
            scroll.setBorderType(NSBorderType::NoBorder);
            scroll.setHasVerticalScroller(true);
            scroll.setHasHorizontalScroller(false);
            scroll.setScrollerStyle(NSScrollerStyle::Overlay);
            scroll.setScrollerKnobStyle(NSScrollerKnobStyle::Light);
            scroll.setVerticalScrollElasticity(NSScrollElasticity::Allowed);
            scroll.setWantsLayer(true);
            let doc = Sheet::new(mtm);
            doc.setFrame(cg(Rect { x: 0.0, y: 0.0, w: area.frame.w, h: area.content_height }));
            for item in &area.items {
                let view = self.piece(item);
                doc.addSubview(&view);
            }
            scroll.setDocumentView(Some(&doc));
            if let Some(saved_y) = previous_scroll_y {
                let max_y = (area.content_height - area.frame.h).max(0.0);
                let clamped = saved_y.clamp(0.0, max_y);
                scroll.contentView().scrollToPoint(NSPoint::new(0.0, clamped));
                scroll.reflectScrolledClipView(&scroll.contentView());
            }
            let scroll_as_view: Retained<NSView> = Retained::into_super(scroll.clone());
            panel.addSubview(&scroll_as_view);
            fade_targets.push((scroll_as_view, area.frame.bottom()));
            scroll_view_created = Some(scroll);
        }
        self.addSubview(&panel);
        if moves && !in_place {
            let head = ivars.edge.get().head();
            for (view, lower_edge) in &fade_targets {
                let Some(layer) = view.layer() else { continue };
                let wait = if *lower_edge <= head {
                    // Words beside the notch wait for the mark to have passed.
                    if opens { spring.reaches(0.93) } else { 0.05 }
                } else {
                    shape::appears_after(from, to, spring, *lower_edge) + if opens { 0.0 } else { 0.05 }
                };
                let shown = layer.opacity();
                at_once(|| {
                    layer.setOpacity(0.0);
                    fade(&layer, shown, FADE_IN, wait);
                });
            }
        }
        // Briefly flash the overlay scrollbar when opening a scrollable list so remaining items are discoverable.
        if opens {
            if let Some(scroll) = scroll_view_created {
                scroll.flashScrollers();
            }
        }
        if is_new {
            self.say();
        }
        ivars.panel.replace(Some(Retained::into_super(panel)));
        ivars.drawn.replace(Some(content));
    }

    /// What VoiceOver reads when a card opens.
    fn say(&self) {
        let machine = self.ivars().machine.borrow();
        if machine.shown != Shown::Card {
            return;
        }
        let Some(card) = &machine.view.card else { return };
        let words = [card.word.as_str(), card.title.as_str(), card.command.as_deref().unwrap_or(""), card.detail.as_str()];
        let words: Vec<&str> = words.into_iter().filter(|part| !part.is_empty()).collect();
        let info: Retained<NSMutableDictionary<NSString, AnyObject>> = NSMutableDictionary::new();
        // SAFETY: the keys and values AppKit names for an announcement, posted for the app's own window.
        unsafe {
            let text = NSString::from_str(&words.join(". "));
            info.setObject_forKey(&*text, objc2::runtime::ProtocolObject::from_ref(objc2_app_kit::NSAccessibilityAnnouncementKey));
            let priority = NSNumber::new_isize(objc2_app_kit::NSAccessibilityPriorityLevel::High.0);
            info.setObject_forKey(&*priority, objc2::runtime::ProtocolObject::from_ref(objc2_app_kit::NSAccessibilityPriorityKey));
            if let Some(window) = self.window() {
                objc2_app_kit::NSAccessibilityPostNotificationWithUserInfo(&window, objc2_app_kit::NSAccessibilityAnnouncementRequestedNotification, Some(&info));
            }
        }
    }

    fn piece(&self, item: &Item) -> Retained<NSView> {
        let mtm = self.mtm();
        let frame = cg(item.frame);
        match &item.kind {
            Kind::Text { text, font: face, ink: tint, wraps, at_end } => {
                let label = if *wraps { NSTextField::wrappingLabelWithString(&NSString::from_str(text), mtm) } else { NSTextField::labelWithString(&NSString::from_str(text), mtm) };
                label.setSelectable(false);
                label.setFont(Some(&font(*face)));
                label.setTextColor(Some(&ink(*tint)));
                if *wraps {
                    // A command has long words without a space in them: it breaks inside one rather than losing its end.
                    label.setLineBreakMode(if *face == Font::Code { NSLineBreakMode::ByCharWrapping } else { NSLineBreakMode::ByWordWrapping });
                    label.setMaximumNumberOfLines(0);
                } else {
                    label.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
                }
                if *at_end {
                    label.setAlignment(NSTextAlignment::Right);
                }
                label.setFrame(frame);
                Retained::into_super(Retained::into_super(label))
            }
            Kind::Agent(agent) => {
                let view = NSImageView::new(mtm);
                view.setFrame(frame);
                view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
                view.setImage(self.ivars().icons.borrow().get(agent).map(|image| &**image));
                view.setAccessibilityElement(false);
                Retained::into_super(Retained::into_super(view))
            }
            Kind::Dots(_) | Kind::Dot(_) | Kind::Ground => {
                let view = Sheet::new(mtm);
                view.setFrame(frame);
                view.setWantsLayer(true);
                if let Some(layer) = view.layer() {
                    match &item.kind {
                        Kind::Dots(tone) => {
                            let dots = dot_layers(item.frame.w, *tone);
                            for dot in &dots {
                                layer.addSublayer(dot);
                            }
                            if self.moves() {
                                wave(&dots);
                            }
                        }
                        Kind::Dot(tone) => {
                            layer.setBackgroundColor(Some(&colour(rgb(*tone), 1.0).CGColor()));
                            layer.setCornerRadius(item.frame.w / 2.0);
                        }
                        _ => {
                            layer.setBackgroundColor(Some(&white(0.075).CGColor()));
                            layer.setCornerRadius(14.0);
                            layer.setCornerCurve(unsafe { kCACornerCurveContinuous });
                        }
                    }
                }
                Retained::into_super(view)
            }
            Kind::Keycap(text) => keycap_view(mtm, frame, text),
            Kind::Button { id, label, look, busy, off, shortcut, selected } => self.press(id, label, *look, *busy, *off, shortcut.as_deref(), *selected, frame),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn press(&self, id: &str, label: &str, look: Look, busy: bool, off: bool, shortcut: Option<&str>, selected: bool, frame: NSRect) -> Retained<NSView> {
        let mtm = self.mtm();
        let press = Press::alloc(mtm).set_ivars(PressIvars { id: id.into(), card: self.ivars().machine.borrow().card_shown().map(str::to_owned), look, off: off || busy, selected });
        // SAFETY: NSButton's initialiser.
        let press: Retained<Press> = unsafe { msg_send![super(press), initWithFrame: frame] };
        press.setBezelStyle(NSBezelStyle::Push);
        press.setBordered(false);
        press.setWantsLayer(true);
        let tint = if look == Look::Solid { NSColor::blackColor() } else { white(if off { 0.4 } else { 1.0 }) };
        let shows_words = matches!(look, Look::Solid | Look::Filled | Look::Plain | Look::Choice) && !busy;
        // An answer begins where the text of the card does, not against the button's edge.
        let words = match (shows_words, look) {
            (true, Look::Choice) => format!("   {label}"),
            (true, _) => label.to_string(),
            (false, _) => String::new(),
        };
        if shows_words && look != Look::Choice {
            if let Some(hint) = shortcut {
                let hint_tint = if look == Look::Solid { colour((0.0, 0.0, 0.0), 0.55) } else { white(if off { 0.25 } else { 0.55 }) };
                press.setAttributedTitle(&styled_with_hint(&words, hint, &font(Font::Name), &tint, &hint_tint));
            } else {
                press.setAttributedTitle(&styled(&words, &font(Font::Name), &tint));
            }
        } else {
            press.setAttributedTitle(&styled(&words, &font(Font::Name), &tint));
        }
        if look == Look::Choice {
            press.setAlignment(NSTextAlignment::Left);
            if let Some(hint) = shortcut.filter(|_| !busy) {
                let badge = keycap_view(mtm, NSRect::new(NSPoint::new(frame.size.width - 28.0, (frame.size.height - 20.0) / 2.0), NSSize::new(20.0, 20.0)), hint);
                press.addSubview(&badge);
            }
        }
        press.setAccessibilityLabel(Some(&NSString::from_str(&if busy { format!("{label}, sending") } else { label.to_string() })));
        if look == Look::Fold {
            press.setToolTip(Some(&NSString::from_str("Fold (Esc)")));
        } else if look == Look::Open {
            press.setToolTip(Some(&NSString::from_str("Open session (O)")));
        }
        // SAFETY: the surface outlives its buttons, and the method takes the button that was pressed.
        unsafe {
            press.setTarget(Some(self));
            press.setAction(Some(sel!(islandPress:)));
        }
        press.setEnabled(!off && !busy);
        if let Some(layer) = press.layer() {
            let (w, h) = (frame.size.width, frame.size.height);
            layer.setCornerRadius(match look { Look::Fold => 8.0, Look::Open => 10.0, _ => 14.0f64.min(h / 2.0) });
            layer.setCornerCurve(unsafe { kCACornerCurveContinuous });
            // Buttons are flipped views, so these are drawn with y going down, as everything here.
            let sign: &[(f64, f64)] = match look {
                Look::Fold => &[(-4.0, 2.0), (0.0, -2.0), (4.0, 2.0)],
                _ => &[(-3.0, 3.0), (3.0, -3.0), (-1.5, -3.0), (3.0, -3.0), (3.0, 1.5)],
            };
            if matches!(look, Look::Fold | Look::Open) {
                let points: Vec<(f64, f64)> = sign.iter().map(|(x, y)| (w / 2.0 + x, h / 2.0 + y)).collect();
                layer.addSublayer(&line_layer(&points, 1.4, &white(0.86)));
            }
            if busy {
                let dots = dot_layers(16.0, Tone::Working);
                for dot in &dots {
                    let at = dot.position();
                    dot.setPosition(CGPoint::new(w / 2.0 - 8.0 + at.x, h / 2.0 - 8.0 + at.y));
                    dot.setBackgroundColor(Some(&tint.CGColor()));
                    layer.addSublayer(dot);
                }
                if self.moves() {
                    wave(&dots);
                }
            }
        }
        press.paint(selected);
        let options = NSTrackingAreaOptions::MouseEnteredAndExited | NSTrackingAreaOptions::ActiveAlways | NSTrackingAreaOptions::InVisibleRect;
        // SAFETY: the button is the owner and lives as long as its area.
        let area = unsafe { NSTrackingArea::initWithRect_options_owner_userInfo(NSTrackingArea::alloc(), NSRect::ZERO, options, Some(&press), None) };
        press.addTrackingArea(&area);
        Retained::into_super(Retained::into_super(Retained::into_super(press)))
    }

    /// Release WindowServer key focus back to the previously focused app without calling the
    /// forbidden `resignKeyWindow()`, keeping the panel visible if it stays on screen (e.g. Folded).
    fn release_key(&self) {
        let Some(window) = self.window() else { return };
        if let Some(panel) = window.downcast_ref::<Window>() {
            panel.ivars().takes_key.set(false);
        }
        if window.isKeyWindow() {
            let visible = window.isVisible();
            window.orderOut(None);
            if visible {
                window.orderFrontRegardless();
            }
        }
    }

    fn scroll_row_into_view(&self, index: usize) {
        let Some(panel) = &*self.ivars().panel.borrow() else { return };
        for view in panel.subviews().iter() {
            if let Some(scroll) = view.downcast_ref::<NSScrollView>() {
                let row_h = 48.0;
                let top = index as f64 * row_h;
                let bottom = top + row_h;
                let clip = scroll.contentView();
                let bounds = clip.bounds();
                let mut next_y = bounds.origin.y;
                if top < bounds.origin.y {
                    next_y = top;
                } else if bottom > bounds.origin.y + bounds.size.height {
                    next_y = (bottom - bounds.size.height).max(0.0);
                }
                if (next_y - bounds.origin.y).abs() > 0.5 {
                    clip.scrollToPoint(NSPoint::new(0.0, next_y));
                    scroll.reflectScrolledClipView(&clip);
                }
                break;
            }
        }
    }

    fn handle_key(&self, event: &NSEvent) -> bool {
        let flags = event.modifierFlags();
        let has_command_modifier = flags.intersects(NSEventModifierFlags::Command | NSEventModifierFlags::Control | NSEventModifierFlags::Option);
        let chars = event.charactersIgnoringModifiers().map(|s| s.to_string());
        let Some(key) = decode_key(event.keyCode(), chars.as_deref(), flags.contains(NSEventModifierFlags::Shift), has_command_modifier) else {
            return false;
        };
        let card_ready = self.ivars().guard.borrow().takes_press(Instant::now());
        let outcome = {
            let machine = self.ivars().machine.borrow();
            handle_key(machine.shown, &machine.view, self.ivars().selected.get(), key, card_ready)
        };
        match outcome {
            KeyOutcome::Ignored => false,
            KeyOutcome::Fold => {
                self.ivars().selected.set(None);
                self.run(|machine| machine.fold());
                self.release_key();
                true
            }
            KeyOutcome::SelectRow(index) => {
                self.ivars().selected.set(Some(index));
                self.show(Shown::List, false);
                self.scroll_row_into_view(index);
                true
            }
            KeyOutcome::Trigger(action) => {
                if self.ivars().machine.borrow().card_shown() != action.card.as_deref() {
                    return false;
                }
                self.ivars().selected.set(None);
                if action.card.is_none() {
                    self.run(|machine| machine.fold());
                } else {
                    self.run(|machine| machine.resign_keyboard());
                }
                self.release_key();
                (self.ivars().report)(action);
                true
            }
        }
    }

    /// The pointer is heard on the island as it will be, not on the window.
    fn track(&self, shape: &Shape) {
        if let Some(old) = self.ivars().tracking.take() {
            self.removeTrackingArea(&old);
        }
        let rect = cg(Rect { x: (WINDOW.0 - shape.width) / 2.0, y: 0.0, w: shape.width, h: shape.height });
        let mut options = NSTrackingAreaOptions::MouseEnteredAndExited | NSTrackingAreaOptions::ActiveAlways;
        // Already inside when the area is made: AppKit then says only when it leaves.
        if self.pointer_is_in(shape) {
            options |= NSTrackingAreaOptions::AssumeInside;
        }
        // SAFETY: the surface is the owner and removes its area before making another.
        let area = unsafe { NSTrackingArea::initWithRect_options_owner_userInfo(NSTrackingArea::alloc(), rect, options, Some(self), None) };
        self.addTrackingArea(&area);
        self.ivars().tracking.replace(Some(area));
    }

    fn pointer_is_in(&self, shape: &Shape) -> bool {
        let Some(window) = self.window() else { return false };
        let at = NSEvent::mouseLocation();
        let frame = window.frame();
        shape.holds(at.x - frame.origin.x - WINDOW.0 / 2.0, frame.origin.y + frame.size.height - at.y)
    }
}

define_class!(
    /// A plain view with y going down.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "TerminalXIslandSheet"]
    struct Sheet;

    impl Sheet {
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> Bool {
            Bool::YES
        }
    }
);

impl Sheet {
    fn new(mtm: MainThreadMarker) -> Retained<Sheet> {
        let this = Sheet::alloc(mtm).set_ivars(());
        // SAFETY: NSView's plain initialiser.
        unsafe { msg_send![super(this), init] }
    }
}

struct WindowIvars {
    /// True only while opened via the system-wide keyboard shortcut, so hover and notifications never steal focus.
    takes_key: Cell<bool>,
    surface: RefCell<Option<Retained<Surface>>>,
}

define_class!(
    /// A panel that may stand over the menu bar and only takes the keyboard when explicitly opened by shortcut.
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "TerminalXIslandPanel"]
    #[ivars = WindowIvars]
    struct Window;

    impl Window {
        #[unsafe(method(constrainFrameRect:toScreen:))]
        fn constrain(&self, frame: NSRect, _screen: Option<&NSScreen>) -> NSRect {
            frame
        }

        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key(&self) -> Bool {
            Bool::new(self.ivars().takes_key.get())
        }

        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main(&self) -> Bool {
            Bool::NO
        }

        #[unsafe(method(keyDown:))]
        fn key_down(&self, event: &NSEvent) {
            if self.ivars().takes_key.get() {
                if let Some(surface) = self.ivars().surface.borrow().as_ref() {
                    surface.handle_key(event);
                }
            }
        }
    }
);

/// The island of this app. Made on the main thread at the first news, and kept.
pub struct Island {
    surface: Retained<Surface>,
    window: Retained<Window>,
}

impl Island {
    pub fn new(mtm: MainThreadMarker, report: Report) -> Island {
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WINDOW.0, WINDOW.1));
        let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
        let window = Window::alloc(mtm).set_ivars(WindowIvars { takes_key: Cell::new(false), surface: RefCell::new(None) });
        // SAFETY: NSPanel's designated initialiser.
        let window: Retained<Window> = unsafe { msg_send![super(window), initWithContentRect: frame, styleMask: style, backing: NSBackingStoreType::Buffered, defer: false] };
        // SAFETY: the `Retained` here owns the window; AppKit must not let go of it as well.
        unsafe { window.setReleasedWhenClosed(false) };
        window.setOpaque(false);
        window.setBackgroundColor(Some(&NSColor::clearColor()));
        window.setHasShadow(false);
        window.setMovable(false);
        window.setHidesOnDeactivate(false);
        window.setLevel(LEVEL);
        window.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::IgnoresCycle,
        );
        let surface = Surface::new(mtm, report);
        window.ivars().surface.replace(Some(surface.clone()));
        let ground = Sheet::new(mtm);
        ground.setFrame(frame);
        // Given its layer before it asks for one, a view leaves the layer to its owner.
        ground.setLayer(Some(&surface.ivars().layers.root));
        ground.setWantsLayer(true);
        let content = Sheet::new(mtm);
        content.setFrame(frame);
        window.setContentView(Some(&content));
        content.addSubview(&ground);
        content.addSubview_positioned_relativeTo(&surface, NSWindowOrderingMode::Above, Some(&ground));
        // SAFETY: the surface is never let go of, so the centre never calls a view that is gone.
        unsafe {
            let center = objc2_foundation::NSNotificationCenter::defaultCenter();
            center.addObserver_selector_name_object(
                &surface,
                sel!(islandScreens:),
                Some(objc2_app_kit::NSApplicationDidChangeScreenParametersNotification),
                None,
            );
            center.addObserver_selector_name_object(
                &surface,
                sel!(islandResignKey:),
                Some(objc2_app_kit::NSWindowDidResignKeyNotification),
                Some(&window),
            );
        }
        surface.place();
        surface.show(Shown::Rest, false);
        Island { surface, window }
    }

    pub fn tell(&self, view: View) {
        self.surface.run(|machine| machine.tell(view));
    }

    /// Open or close the island from its system-wide shortcut, taking keyboard shortcuts while open.
    pub fn toggle_keyboard(&self, allow_empty_list: bool) {
        self.surface.run(|machine| machine.toggle_keyboard(allow_empty_list));
        let keyboard = self.surface.ivars().machine.borrow().is_keyboard();
        if keyboard {
            self.window.ivars().takes_key.set(true);
            self.window.makeKeyAndOrderFront(None);
        } else {
            self.surface.release_key();
        }
    }

    /// The agents' marks, drawn by the window once: PNG at three times twenty points.
    pub fn set_icons(&self, icons: &HashMap<String, Vec<u8>>) {
        for (agent, png) in icons {
            if let Some(image) = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(png)) {
                image.setSize(NSSize::new(20.0, 20.0));
                self.surface.ivars().icons.borrow_mut().insert(agent.clone(), image);
            }
        }
    }
}
