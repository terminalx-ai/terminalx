//! The island's shape and movement as plain numbers: no AppKit, so every platform tests them.
//! Points, with y going down from the top edge of the display.

use super::state::Shown;

/// Room the folded island takes on each side of the notch.
const WING: f64 = 40.0;
pub const CARD_WIDTH: f64 = 420.0;
pub const LIST_WIDTH: f64 = 460.0;
/// The window holds the largest state and never resizes. A longer card is not made: `island.ts` keeps requests short.
pub const WINDOW: (f64, f64) = (560.0, 560.0);

/// The part of a display's top edge the island hangs from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Edge {
    /// Zero on a display without a notch.
    pub notch_width: f64,
    pub bar_height: f64,
}

impl Edge {
    pub fn has_notch(&self) -> bool {
        self.notch_width > 0.0
    }

    /// The line beside the notch, where a card says its state.
    pub fn head(&self) -> f64 {
        self.bar_height.clamp(28.0, 44.0)
    }
}

/// One state of the island, in the numbers that move between states.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shape {
    pub width: f64,
    pub height: f64,
    pub corner: f64,
    /// How far the shoulders reach out where the island meets the edge.
    pub shoulder: f64,
    /// The mark and the number, from the middle of the island.
    pub mark_x: f64,
    pub count_x: f64,
    pub middle_y: f64,
}

impl Shape {
    pub fn of(shown: Shown, edge: Edge, content: (f64, f64)) -> Shape {
        let bar = edge.head();
        let folded = if edge.has_notch() {
            Shape {
                width: edge.notch_width + 2.0 * WING,
                height: edge.bar_height,
                corner: 11.0,
                shoulder: 6.0,
                mark_x: -(edge.notch_width + WING) / 2.0,
                count_x: (edge.notch_width + WING) / 2.0,
                middle_y: edge.bar_height / 2.0,
            }
        } else {
            let height = edge.bar_height.clamp(22.0, 30.0);
            Shape { width: 84.0, height, corner: height.min(26.0) / 2.0, shoulder: 6.0, mark_x: -20.0, count_x: 20.0, middle_y: height / 2.0 }
        };
        match shown {
            Shown::Rest if edge.has_notch() => Shape { width: edge.notch_width, corner: 10.0, mark_x: folded.mark_x + WING, count_x: folded.count_x - WING, ..folded },
            Shown::Rest => Shape { height: 0.0, shoulder: 0.0, ..folded },
            Shown::Folded => folded,
            Shown::Swell => Shape { width: folded.width + 12.0, height: folded.height + 4.0, corner: folded.corner + 1.0, shoulder: 7.0, ..folded },
            Shown::Card | Shown::List => {
                let (width, height) = content;
                Shape { width, height, corner: 25.0, shoulder: 12.0, mark_x: 26.0 - width / 2.0, count_x: width / 2.0 - 24.0, middle_y: bar / 2.0 }
            }
        }
    }

    pub fn area(&self) -> f64 {
        self.width * self.height
    }

    /// Whether a point is on the island, `x` from its middle.
    pub fn holds(&self, x: f64, y: f64) -> bool {
        x.abs() <= self.width / 2.0 && (0.0..=self.height).contains(&y)
    }
}

/// A spring in the terms AppKit's own are given in: how long it takes to respond, and how much of a bounce is damped.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spring {
    pub response: f64,
    pub damping: f64,
}

pub const OPENS: Spring = Spring { response: 0.38, damping: 0.80 };
pub const CLOSES: Spring = Spring { response: 0.30, damping: 1.0 };
pub const SWELLS: Spring = Spring { response: 0.22, damping: 0.86 };
/// How long content has begun to leave before the body follows.
pub const CLOSE_DELAY: f64 = 0.045;

impl Spring {
    fn frequency(&self) -> f64 {
        std::f64::consts::TAU / self.response
    }

    /// For a mass of one, as `CASpringAnimation` takes it.
    pub fn stiffness(&self) -> f64 {
        self.frequency().powi(2)
    }

    pub fn friction(&self) -> f64 {
        2.0 * self.damping * self.frequency()
    }

    /// The share of its way the spring has gone after `t` seconds.
    pub fn at(&self, t: f64) -> f64 {
        if t <= 0.0 {
            return 0.0;
        }
        let w = self.frequency();
        if self.damping >= 1.0 {
            return 1.0 - (-w * t).exp() * (1.0 + w * t);
        }
        let d = w * (1.0 - self.damping * self.damping).sqrt();
        1.0 - (-self.damping * w * t).exp() * ((d * t).cos() + self.damping * w / d * (d * t).sin())
    }

    /// When the spring has carried the shape past `share` of its way, in seconds.
    pub fn reaches(&self, share: f64) -> f64 {
        let mut t = 0.0;
        while t < 0.5 && self.at(t) < share {
            t += 0.004;
        }
        t
    }
}

pub fn spring(from: &Shape, to: &Shape, swells: bool) -> Spring {
    if swells {
        SWELLS
    } else if to.area() > from.area() {
        OPENS
    } else {
        CLOSES
    }
}

/// When a piece of content may begin to appear: once the body reaches past its lower edge, so nothing is ever drawn
/// outside the island.
pub fn appears_after(from: &Shape, to: &Shape, spring: Spring, lower_edge: f64) -> f64 {
    let way = to.height - from.height;
    if way <= 1.0 {
        return 0.0;
    }
    let share = ((lower_edge + 6.0 - from.height) / way).clamp(0.72, 0.985);
    spring.reaches(share)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTCH: Edge = Edge { notch_width: 185.0, bar_height: 32.0 };
    const PLAIN: Edge = Edge { notch_width: 0.0, bar_height: 24.0 };

    #[test]
    fn at_rest_the_island_is_the_notch_or_nothing() {
        let rest = Shape::of(Shown::Rest, NOTCH, (0.0, 0.0));
        assert_eq!((rest.width, rest.height), (185.0, 32.0));
        assert_eq!(Shape::of(Shown::Rest, PLAIN, (0.0, 0.0)).height, 0.0);
    }

    #[test]
    fn folded_the_mark_and_the_number_stand_beside_the_notch_and_never_under_it() {
        let folded = Shape::of(Shown::Folded, NOTCH, (0.0, 0.0));
        assert!(folded.mark_x + 8.0 < -185.0 / 2.0 && folded.count_x - 8.0 > 185.0 / 2.0);
        assert!(folded.mark_x - 8.0 > -folded.width / 2.0);
        // A display without a notch gets no drawn-on one.
        assert!(Shape::of(Shown::Folded, PLAIN, (0.0, 0.0)).width < 100.0);
    }

    #[test]
    fn a_display_without_a_notch_stays_inside_its_menu_bar_while_folded() {
        for bar_height in [22.0, 24.0, 30.0] {
            assert!(Shape::of(Shown::Folded, Edge { notch_width: 0.0, bar_height }, (0.0, 0.0)).height <= bar_height);
        }
    }

    #[test]
    fn a_spring_starts_at_nothing_arrives_and_bounces_only_when_it_opens() {
        for spring in [OPENS, CLOSES, SWELLS] {
            assert_eq!(spring.at(0.0), 0.0);
            assert!((spring.at(1.2) - 1.0).abs() < 0.001);
        }
        let highest = |spring: Spring| (0..400).map(|i| spring.at(i as f64 / 400.0)).fold(0.0, f64::max);
        assert!(highest(OPENS) > 1.005 && highest(OPENS) < 1.03);
        assert!(highest(CLOSES) <= 1.0);
        assert!((OPENS.stiffness() - 273.4).abs() < 0.1 && (OPENS.friction() - 26.5).abs() < 0.1);
    }

    #[test]
    fn content_waits_until_the_island_is_under_it() {
        let from = Shape::of(Shown::Folded, NOTCH, (0.0, 0.0));
        let to = Shape::of(Shown::Card, NOTCH, (CARD_WIDTH, 196.0));
        let mut before = 0.0;
        for lower_edge in [84.0, 128.0, 182.0] {
            let wait = appears_after(&from, &to, OPENS, lower_edge);
            let reached = from.height + (to.height - from.height) * OPENS.at(wait);
            assert!(reached >= lower_edge, "at {wait}s the body reaches {reached}, not {lower_edge}");
            assert!(wait >= before);
            before = wait;
        }
        assert_eq!(appears_after(&to, &from, CLOSES, 20.0), 0.0);
    }

    #[test]
    fn only_the_island_itself_takes_the_pointer() {
        let card = Shape::of(Shown::Card, NOTCH, (CARD_WIDTH, 196.0));
        assert!(card.holds(0.0, 10.0) && card.holds(-209.0, 190.0));
        assert!(!card.holds(212.0, 10.0) && !card.holds(0.0, 200.0));
    }
}
